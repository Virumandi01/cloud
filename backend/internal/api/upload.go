package api

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"

	"cloud-core/internal/auth"
	"cloud-core/internal/storage"
	"cloud-core/internal/users"
)

const (
	MaxChunkBytes    = 32 * 1024 * 1024 // 32MB max per chunk request
	MaxChunksPerFile = 10000
)

type UploadHandler struct {
	dataDir     string
	userManager *users.UserManager
	sessions    *auth.SessionStore

	locksMu     sync.Mutex
	uploadLocks map[string]*sync.Mutex
}

func NewUploadHandler(dataDir string, um *users.UserManager, sessions *auth.SessionStore) *UploadHandler {
	return &UploadHandler{
		dataDir:     dataDir,
		userManager: um,
		sessions:    sessions,
		uploadLocks: make(map[string]*sync.Mutex),
	}
}

func (h *UploadHandler) getUploadLock(key string) *sync.Mutex {
	h.locksMu.Lock()
	defer h.locksMu.Unlock()
	lk, exists := h.uploadLocks[key]
	if !exists {
		lk = &sync.Mutex{}
		h.uploadLocks[key] = lk
	}
	return lk
}

func (h *UploadHandler) releaseUploadLock(key string) {
	h.locksMu.Lock()
	defer h.locksMu.Unlock()
	delete(h.uploadLocks, key)
}

func (h *UploadHandler) HandleChunk(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	// Authenticate strictly from server session cookie
	username, ok := h.sessions.GetUser(r)
	if !ok || !storage.ValidateIdentifier(username) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	uploadID := r.Header.Get("X-Upload-ID")
	if !storage.ValidateIdentifier(uploadID) {
		http.Error(w, "invalid upload id", http.StatusBadRequest)
		return
	}

	chunkIdx, err := strconv.Atoi(r.Header.Get("X-Chunk-Index"))
	if err != nil || chunkIdx < 0 {
		http.Error(w, "invalid chunk index", http.StatusBadRequest)
		return
	}

	totalChunks, err := strconv.Atoi(r.Header.Get("X-Total-Chunks"))
	if err != nil || totalChunks <= 0 || totalChunks > MaxChunksPerFile {
		http.Error(w, "invalid total chunks", http.StatusBadRequest)
		return
	}

	if chunkIdx >= totalChunks {
		http.Error(w, "chunk index out of range", http.StatusBadRequest)
		return
	}

	rawFileName, err := url.QueryUnescape(r.Header.Get("X-File-Name"))
	if err != nil || strings.TrimSpace(rawFileName) == "" {
		http.Error(w, "invalid file name", http.StatusBadRequest)
		return
	}

	finalTarget, cleanRel, err := storage.SafeUserPath(h.dataDir, username, rawFileName)
	if err != nil || cleanRel == "" {
		http.Error(w, "forbidden target path", http.StatusBadRequest)
		return
	}

	expectedHash := strings.TrimSpace(r.Header.Get("X-Chunk-SHA256"))

	// Enforce hard body limit per chunk
	r.Body = http.MaxBytesReader(w, r.Body, MaxChunkBytes)

	chunkSessionDir := filepath.Join(h.dataDir, "users", username, ".chunks", uploadID)
	if err := os.MkdirAll(chunkSessionDir, 0755); err != nil {
		http.Error(w, "failed preparing staging directory", http.StatusInternalServerError)
		return
	}

	// Write to temporary part file first, then atomically rename to .done so parallel workers never read half-written chunks
	tmpPart := filepath.Join(chunkSessionDir, fmt.Sprintf("part_%06d.tmp", chunkIdx))
	donePart := filepath.Join(chunkSessionDir, fmt.Sprintf("part_%06d.done", chunkIdx))

	outFile, err := os.Create(tmpPart)
	if err != nil {
		http.Error(w, "failed allocating chunk", http.StatusInternalServerError)
		return
	}

	hasher := sha256.New()
	buf := make([]byte, 1024*1024)
	written, copyErr := io.CopyBuffer(io.MultiWriter(outFile, hasher), r.Body, buf)
	closeErr := outFile.Close()

	if copyErr != nil || closeErr != nil {
		_ = os.Remove(tmpPart)
		http.Error(w, "chunk stream failed", http.StatusBadRequest)
		return
	}

	if err := h.userManager.CheckQuota(username, written); err != nil {
		_ = os.Remove(tmpPart)
		http.Error(w, err.Error(), http.StatusRequestEntityTooLarge)
		return
	}

	calculatedHash := hex.EncodeToString(hasher.Sum(nil))
	if expectedHash != "" && !strings.EqualFold(calculatedHash, expectedHash) {
		_ = os.Remove(tmpPart)
		http.Error(w, "checksum mismatch", http.StatusUnprocessableEntity)
		return
	}

	if err := os.Rename(tmpPart, donePart); err != nil {
		_ = os.Remove(tmpPart)
		http.Error(w, "failed committing chunk", http.StatusInternalServerError)
		return
	}

	// Synchronize completion check and assembly with per-upload mutex (eliminates concurrent assembly races)
	lockKey := username + ":" + uploadID
	lk := h.getUploadLock(lockKey)
	lk.Lock()
	defer lk.Unlock()

	assembled := false
	var finalSHA string

	if h.allChunksComplete(chunkSessionDir, totalChunks) {
		finalSHA, err = h.assembleAtomic(username, chunkSessionDir, finalTarget, totalChunks)
		if err != nil {
			http.Error(w, "failed assembling file", http.StatusInternalServerError)
			return
		}
		assembled = true
		h.releaseUploadLock(lockKey)
	}

	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"chunk":     chunkIdx,
		"written":   written,
		"sha256":    calculatedHash,
		"assembled": assembled,
		"file_hash": finalSHA,
	})
}

func (h *UploadHandler) allChunksComplete(sessionDir string, totalChunks int) bool {
	for i := 0; i < totalChunks; i++ {
		if _, err := os.Stat(filepath.Join(sessionDir, fmt.Sprintf("part_%06d.done", i))); err != nil {
			return false
		}
	}
	return true
}

func (h *UploadHandler) assembleAtomic(username, sessionDir, finalTarget string, totalChunks int) (string, error) {
	if err := os.MkdirAll(filepath.Dir(finalTarget), 0755); err != nil {
		return "", err
	}

	// If replacing an existing file, track its old size so quota delta is exact
	var existingSize int64
	if oldInfo, err := os.Stat(finalTarget); err == nil && !oldInfo.IsDir() {
		existingSize = oldInfo.Size()
	}

	tempTarget := finalTarget + ".assembling"
	out, err := os.Create(tempTarget)
	if err != nil {
		return "", err
	}

	hasher := sha256.New()
	mw := io.MultiWriter(out, hasher)
	buf := make([]byte, 1024*1024)
	var totalSize int64

	for i := 0; i < totalChunks; i++ {
		p := filepath.Join(sessionDir, fmt.Sprintf("part_%06d.done", i))
		pf, err := os.Open(p)
		if err != nil {
			_ = out.Close()
			_ = os.Remove(tempTarget)
			return "", err
		}
		n, copyErr := io.CopyBuffer(mw, pf, buf)
		_ = pf.Close()
		if copyErr != nil {
			_ = out.Close()
			_ = os.Remove(tempTarget)
			return "", copyErr
		}
		totalSize += n
	}

	if err := out.Close(); err != nil {
		_ = os.Remove(tempTarget)
		return "", err
	}

	if err := h.userManager.CheckQuota(username, totalSize-existingSize); err != nil {
		_ = os.Remove(tempTarget)
		return "", err
	}

	// Atomic rename into final destination only after full verification
	if err := os.Rename(tempTarget, finalTarget); err != nil {
		_ = os.Remove(tempTarget)
		return "", err
	}

	if err := h.userManager.AddUsedBytes(username, totalSize-existingSize); err != nil {
		return "", err
	}

	_ = os.RemoveAll(sessionDir)
	return hex.EncodeToString(hasher.Sum(nil)), nil
}

func (h *UploadHandler) HandleCancel(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	username, ok := h.sessions.GetUser(r)
	if !ok || !storage.ValidateIdentifier(username) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	uploadID := r.Header.Get("X-Upload-ID")
	if !storage.ValidateIdentifier(uploadID) {
		http.Error(w, "invalid upload id", http.StatusBadRequest)
		return
	}

	lockKey := username + ":" + uploadID
	lk := h.getUploadLock(lockKey)
	lk.Lock()
	defer lk.Unlock()

	chunkSessionDir := filepath.Join(h.dataDir, "users", username, ".chunks", uploadID)
	_ = os.RemoveAll(chunkSessionDir)
	h.releaseUploadLock(lockKey)
	w.WriteHeader(http.StatusOK)
}

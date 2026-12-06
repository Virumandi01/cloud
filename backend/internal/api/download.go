package api

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"cloud-core/internal/auth"
	"cloud-core/internal/storage"
)

type DownloadHandler struct {
	dataDir    string
	accessList *AccessList
	sessions   *auth.SessionStore
}

func NewDownloadHandler(dataDir string, al *AccessList, sessions *auth.SessionStore) *DownloadHandler {
	return &DownloadHandler{
		dataDir:    dataDir,
		accessList: al,
		sessions:   sessions,
	}
}

func (h *DownloadHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	owner := r.URL.Query().Get("user")
	rawPath := r.URL.Query().Get("path")

	if owner == "" || rawPath == "" {
		http.Error(w, "missing user or path parameter", http.StatusBadRequest)
		return
	}

	// Normalize path: strip any leading "{owner}/" or "files/" if passed by older clients
	cleanRel := filepath.ToSlash(filepath.Clean("/" + rawPath))
	cleanRel = strings.TrimPrefix(cleanRel, "/")
	cleanRel = strings.TrimPrefix(cleanRel, owner+"/")
	cleanRel = strings.TrimPrefix(cleanRel, "files/")

	// Security check: allow if logged in as owner OR listed in data/access.txt
	loggedInUser, isAuthenticated := h.sessions.GetUser(r)
	accessKey := owner + "/" + cleanRel

	if !(isAuthenticated && loggedInUser == owner) && !h.accessList.IsPublic(accessKey) {
		http.Error(w, "forbidden: file is private", http.StatusForbidden)
		return
	}

	diskPath := filepath.Join(h.dataDir, "users", owner, "files", filepath.FromSlash(cleanRel))
	f, err := os.Open(diskPath)
	if err != nil {
		http.Error(w, "file not found", http.StatusNotFound)
		return
	}
	defer f.Close()

	fi, err := f.Stat()
	if err != nil || fi.IsDir() {
		http.Error(w, "invalid file", http.StatusBadRequest)
		return
	}

	if r.URL.Query().Get("download") == "true" {
		w.Header().Set("Content-Disposition", "attachment; filename=\""+fi.Name()+"\"")
	} else {
		w.Header().Set("Content-Disposition", "inline; filename=\""+fi.Name()+"\"")
	}

	if strings.EqualFold(filepath.Ext(fi.Name()), ".iso") {
		w.Header().Set("Content-Type", "application/x-iso9660-image")
	}

	// Zero-RAM streaming with full HTTP 206 byte-range support for audio/video scrubbing
	http.ServeContent(w, r, fi.Name(), fi.ModTime(), f)
}

// ServePublic serves files marked public via clean URLs: /public/<path>
// No login required, no username in URL, zero file moving/copying.
func (h *DownloadHandler) ServePublic(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	rawRel := strings.TrimPrefix(r.URL.Path, "/public/")
	cleanRel := strings.TrimPrefix(filepath.ToSlash(filepath.Clean("/"+rawRel)), "/")
	if cleanRel == "" || cleanRel == "." {
		http.NotFound(w, r)
		return
	}

	owner, isPublic := h.accessList.ResolvePublic(cleanRel)
	if !isPublic {
		http.NotFound(w, r)
		return
	}

	diskPath, _, err := storage.SafeUserPath(h.dataDir, owner, cleanRel)
	if err != nil {
		http.NotFound(w, r)
		return
	}

	if strings.EqualFold(filepath.Ext(diskPath), ".iso") {
		w.Header().Set("Content-Type", "application/x-iso9660-image")
	}

	f, err := os.Open(diskPath)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()

	fi, err := f.Stat()
	if err != nil || fi.IsDir() {
		http.NotFound(w, r)
		return
	}

	if r.URL.Query().Get("download") == "true" {
		w.Header().Set("Content-Disposition", "attachment; filename=\""+fi.Name()+"\"")
	} else {
		w.Header().Set("Content-Disposition", "inline; filename=\""+fi.Name()+"\"")
	}

	http.ServeContent(w, r, fi.Name(), fi.ModTime(), f)
}

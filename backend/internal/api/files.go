package api

import (
	"archive/zip"
	"encoding/json"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"cloud-core/internal/auth"
	"cloud-core/internal/storage"
	"cloud-core/internal/users"
)

type FileItem struct {
	Name     string    `json:"name"`
	Path     string    `json:"path"`
	IsDir    bool      `json:"is_dir"`
	Size     int64     `json:"size"`
	ModTime  time.Time `json:"mod_time"`
	IsPublic bool      `json:"is_public"`
	Ext      string    `json:"ext"`
}

type FileHandler struct {
	dataDir     string
	userManager *users.UserManager
	accessList  *AccessList
	sessions    *auth.SessionStore
}

func NewFileHandler(dataDir string, um *users.UserManager, al *AccessList, sessions *auth.SessionStore) *FileHandler {
	return &FileHandler{
		dataDir:     dataDir,
		userManager: um,
		accessList:  al,
		sessions:    sessions,
	}
}

// HandleListFiles lists files and folders for the authenticated session user
// Endpoint: GET /api/files/list?subpath=
func (h *FileHandler) HandleListFiles(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	username, ok := h.sessions.GetUser(r)
	if !ok {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	subpath := r.URL.Query().Get("subpath")
	userFilesDir, cleanSub, err := storage.SafeUserPath(h.dataDir, username, subpath)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	entries, err := os.ReadDir(userFilesDir)
	if err != nil {
		if os.IsNotExist(err) {
			http.Error(w, "directory not found", http.StatusNotFound)
			return
		}
		http.Error(w, "unable to read directory", http.StatusInternalServerError)
		return
	}

	items := make([]FileItem, 0, len(entries))

	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".") || entry.Type()&fs.ModeSymlink != 0 {
			continue
		}

		info, err := entry.Info()
		if err != nil {
			continue
		}

		relPath := filepath.ToSlash(filepath.Join(cleanSub, entry.Name()))
		fullAccessKey := filepath.ToSlash(filepath.Join(username, relPath))
		isPublic := h.accessList != nil && h.accessList.IsPublic(fullAccessKey)

		ext := ""
		if !entry.IsDir() {
			ext = strings.TrimPrefix(strings.ToLower(filepath.Ext(entry.Name())), ".")
		}

		items = append(items, FileItem{
			Name:     entry.Name(),
			Path:     relPath,
			IsDir:    entry.IsDir(),
			Size:     info.Size(),
			ModTime:  info.ModTime(),
			IsPublic: isPublic,
			Ext:      ext,
		})
	}

	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"current_path": cleanSub,
		"items":        items,
	})
}

// HandleDeleteFile deletes selected files/folders safely, deduplicating nested paths and cleaning public permissions
// Endpoint: POST /api/files/delete
func (h *FileHandler) HandleDeleteFile(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	username, ok := h.sessions.GetUser(r)
	if !ok {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, 1<<20) // 1MB max JSON payload
	var req struct {
		Path  string   `json:"path"`
		Paths []string `json:"paths"`
	}

	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "invalid request payload", http.StatusBadRequest)
		return
	}

	rawTargets := req.Paths
	if req.Path != "" {
		rawTargets = append(rawTargets, req.Path)
	}

	targets := deduplicatePaths(rawTargets)
	if len(targets) == 0 {
		http.Error(w, "no valid target paths provided", http.StatusBadRequest)
		return
	}

	var totalReclaimed int64

	for _, relP := range targets {
		targetPath, cleanRel, err := storage.SafeUserPath(h.dataDir, username, relP)
		if err != nil || cleanRel == "" {
			continue
		}

		fi, err := os.Lstat(targetPath)
		if err != nil || fi.Mode()&fs.ModeSymlink != 0 {
			continue
		}

		var itemBytes int64
		if fi.IsDir() {
			walkErr := filepath.WalkDir(targetPath, func(_ string, d os.DirEntry, wErr error) error {
				if wErr != nil {
					return wErr
				}
				if !d.IsDir() && d.Type()&fs.ModeSymlink == 0 {
					inf, iErr := d.Info()
					if iErr != nil {
						return iErr
					}
					itemBytes += inf.Size()
				}
				return nil
			})
			if walkErr != nil {
				http.Error(w, "failed calculating directory size", http.StatusInternalServerError)
				return
			}
		} else {
			itemBytes = fi.Size()
		}

		if err := os.RemoveAll(targetPath); err != nil {
			http.Error(w, "failed deleting item", http.StatusInternalServerError)
			return
		}

		totalReclaimed += itemBytes
		if h.accessList != nil {
			accessKey := filepath.ToSlash(filepath.Join(username, cleanRel))
			_ = h.accessList.RemovePrefix(accessKey)
		}
	}

	if totalReclaimed > 0 {
		if err := h.userManager.AddUsedBytes(username, -totalReclaimed); err != nil {
			http.Error(w, "deleted files but failed updating quota", http.StatusInternalServerError)
			return
		}
	}

	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"status":          "deleted",
		"reclaimed_bytes": totalReclaimed,
	})
}

// HandleDownloadBatch streams selected files and folders as a single ZIP stream via JSON POST or query fallback
// Preserves folder hierarchy, rejects symlinks, uses Store for media and Deflate for documents/text
// Endpoint: POST /api/files/download-batch
func (h *FileHandler) HandleDownloadBatch(w http.ResponseWriter, r *http.Request) {
	username, ok := h.sessions.GetUser(r)
	if !ok {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	var rawPaths []string
	ct := r.Header.Get("Content-Type")

	if r.Method == http.MethodPost && strings.Contains(ct, "application/json") {
		r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
		var req struct {
			Paths []string `json:"paths"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "invalid json payload", http.StatusBadRequest)
			return
		}
		rawPaths = req.Paths
	} else {
		// Handles HTML <form method="POST"> (application/x-www-form-urlencoded) and GET
		if pParam := r.FormValue("paths"); pParam != "" {
			if err := json.Unmarshal([]byte(pParam), &rawPaths); err != nil || len(rawPaths) == 0 {
				rawPaths = strings.Split(pParam, ",")
			}
		}
	}

	targets := deduplicatePaths(rawPaths)
	if len(targets) == 0 || len(targets) > 500 {
		http.Error(w, "invalid selection count", http.StatusBadRequest)
		return
	}

	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", "attachment; filename=\"cloud_selection.zip\"")

	zw := zip.NewWriter(w)

	for _, relP := range targets {
		fullPath, cleanRel, err := storage.SafeUserPath(h.dataDir, username, relP)
		if err != nil || cleanRel == "" {
			continue
		}

		info, err := os.Lstat(fullPath)
		if err != nil || info.Mode()&fs.ModeSymlink != 0 {
			continue
		}

		if info.IsDir() {
			walkErr := filepath.WalkDir(fullPath, func(walkP string, d os.DirEntry, wErr error) error {
				if wErr != nil {
					return wErr
				}
				if d.IsDir() || d.Type()&fs.ModeSymlink != 0 {
					return nil
				}
				fInfo, fErr := d.Info()
				if fErr != nil {
					return fErr
				}
				subRel, rErr := filepath.Rel(fullPath, walkP)
				if rErr != nil {
					return rErr
				}
				zipEntryName := filepath.ToSlash(filepath.Join(cleanRel, subRel))
				return writeZipEntry(zw, walkP, zipEntryName, fInfo)
			})
			if walkErr != nil {
				_ = zw.Close()
				return
			}
			continue
		}

		if err := writeZipEntry(zw, fullPath, cleanRel, info); err != nil {
			_ = zw.Close()
			return
		}
	}

	_ = zw.Close()
}

func writeZipEntry(zw *zip.Writer, diskPath, zipName string, info fs.FileInfo) error {
	hdr, err := zip.FileInfoHeader(info)
	if err != nil {
		return err
	}
	hdr.Name = zipName
	hdr.Method = chooseZipMethod(zipName)

	wr, err := zw.CreateHeader(hdr)
	if err != nil {
		return err
	}

	f, err := os.Open(diskPath)
	if err != nil {
		return err
	}
	defer f.Close()

	_, err = io.Copy(wr, f)
	return err
}

func chooseZipMethod(name string) uint16 {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".mp3", ".m4a", ".aac", ".ogg", ".flac",
		".mp4", ".mov", ".mkv", ".webm", ".avi",
		".jpg", ".jpeg", ".png", ".webp", ".gif",
		".zip", ".gz", ".7z", ".rar", ".pdf":
		return zip.Store
	default:
		return zip.Deflate
	}
}

// deduplicatePaths cleans paths and removes child entries when their parent directory is already included
func deduplicatePaths(raw []string) []string {
	seen := make(map[string]struct{})
	cleaned := make([]string, 0, len(raw))

	for _, p := range raw {
		c := strings.TrimPrefix(filepath.ToSlash(filepath.Clean("/"+strings.TrimSpace(p))), "/")
		if c == "" || c == "." {
			continue
		}
		if _, exists := seen[c]; !exists {
			seen[c] = struct{}{}
			cleaned = append(cleaned, c)
		}
	}

	sort.Slice(cleaned, func(i, j int) bool {
		return len(cleaned[i]) < len(cleaned[j])
	})

	result := make([]string, 0, len(cleaned))
	for _, candidate := range cleaned {
		covered := false
		for _, parent := range result {
			if strings.HasPrefix(candidate, parent+"/") {
				covered = true
				break
			}
		}
		if !covered {
			result = append(result, candidate)
		}
	}
	return result
}

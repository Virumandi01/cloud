package media

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

type VideoItem struct {
	Name      string    `json:"name"`
	Path      string    `json:"path"`
	Ext       string    `json:"ext"`
	SizeBytes int64     `json:"size_bytes"`
	ModTime   time.Time `json:"mod_time"`
}

type MediaHandler struct {
	dataDir string
}

func NewMediaHandler(dataDir string) *MediaHandler {
	return &MediaHandler{dataDir: dataDir}
}

// HandleVideoLibrary scans user's files/ for video files without loading file contents into RAM
// Endpoint: GET /api/media/videos?user=admin
func (h *MediaHandler) HandleVideoLibrary(w http.ResponseWriter, r *http.Request) {
	username := r.URL.Query().Get("user")
	if username == "" {
		http.Error(w, "missing user parameter", http.StatusBadRequest)
		return
	}

	userFilesRoot := filepath.Join(h.dataDir, "users", username, "files")
	var videos []VideoItem

	err := filepath.WalkDir(userFilesRoot, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}

		ext := strings.ToLower(filepath.Ext(d.Name()))
		if isVideoExtension(ext) {
			info, infoErr := d.Info()
			rel, relErr := filepath.Rel(userFilesRoot, p)
			if infoErr == nil && relErr == nil {
				videos = append(videos, VideoItem{
					Name:      d.Name(),
					Path:      filepath.ToSlash(rel),
					Ext:       strings.TrimPrefix(ext, "."),
					SizeBytes: info.Size(),
					ModTime:   info.ModTime(),
				})
			}
		}
		return nil
	})

	if err != nil {
		http.Error(w, "failed scanning video library", http.StatusInternalServerError)
		return
	}

	sort.Slice(videos, func(i, j int) bool {
		return strings.ToLower(videos[i].Name) < strings.ToLower(videos[j].Name)
	})

	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"total":  len(videos),
		"videos": videos,
	})
}

func isVideoExtension(ext string) bool {
	switch ext {
	case ".mp4", ".webm", ".mov", ".m4v", ".mkv":
		return true
	default:
		return false
	}
}

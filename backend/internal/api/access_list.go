package api

import (
	"bufio"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"github.com/fsnotify/fsnotify"
)

type AccessList struct {
	mu       sync.RWMutex
	filePath string
	allowed  map[string]bool
}

func NewAccessList(filePath string) *AccessList {
	al := &AccessList{
		filePath: filePath,
		allowed:  make(map[string]bool),
	}
	al.reload()
	go al.watch()
	return al
}

func (al *AccessList) reload() {
	f, err := os.Open(al.filePath)
	if err != nil {
		if os.IsNotExist(err) {
			_ = os.MkdirAll(filepath.Dir(al.filePath), 0755)
			if cf, cErr := os.Create(al.filePath); cErr == nil {
				_ = cf.Close()
			}
		}
		return
	}
	defer f.Close()

	updated := make(map[string]bool)
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line != "" && !strings.HasPrefix(line, "#") {
			updated[line] = true
		}
	}

	al.mu.Lock()
	al.allowed = updated
	al.mu.Unlock()
}

func (al *AccessList) IsPublic(path string) bool {
	al.mu.RLock()
	defer al.mu.RUnlock()
	return al.allowed[path]
}

func (al *AccessList) watch() {
	watcher, err := fsnotify.NewWatcher()
	if err != nil {
		return
	}
	defer watcher.Close()

	dir := filepath.Dir(al.filePath)
	targetName := filepath.Base(al.filePath)
	_ = watcher.Add(dir)

	for {
		select {
		case event, ok := <-watcher.Events:
			if !ok {
				return
			}
			if filepath.Base(event.Name) == targetName &&
				(event.Has(fsnotify.Write) || event.Has(fsnotify.Create) || event.Has(fsnotify.Rename)) {
				al.reload()
			}
		case _, ok := <-watcher.Errors:
			if !ok {
				return
			}
		}
	}
}

// Add marks a file path as public and writes to access.txt
func (al *AccessList) Add(entry string) error {
	al.mu.Lock()
	defer al.mu.Unlock()

	entry = strings.TrimSpace(entry)
	if entry == "" {
		return nil
	}

	al.allowed[entry] = true
	return al.flush()
}

// Remove unmarks a file and removes it from access.txt
func (al *AccessList) Remove(entry string) error {
	al.mu.Lock()
	defer al.mu.Unlock()

	delete(al.allowed, strings.TrimSpace(entry))
	return al.flush()
}

// RemovePrefix removes an exact entry and all nested child paths under a deleted folder
func (al *AccessList) RemovePrefix(prefix string) error {
	al.mu.Lock()
	defer al.mu.Unlock()

	cleanPrefix := strings.TrimSuffix(strings.TrimSpace(prefix), "/")
	if cleanPrefix == "" {
		return nil
	}

	delete(al.allowed, cleanPrefix)
	dirPrefix := cleanPrefix + "/"
	for k := range al.allowed {
		if strings.HasPrefix(k, dirPrefix) {
			delete(al.allowed, k)
		}
	}
	return al.flush()
}

// Toggle flips the public status
func (al *AccessList) Toggle(entry string) (bool, error) {
	al.mu.Lock()
	defer al.mu.Unlock()

	entry = strings.TrimSpace(entry)
	curr := al.allowed[entry]
	if curr {
		delete(al.allowed, entry)
	} else {
		al.allowed[entry] = true
	}

	return !curr, al.flush()
}

// flush writes current allowed state atomically to data/access.txt
func (al *AccessList) flush() error {
	tmpPath := al.filePath + ".tmp"
	f, err := os.Create(tmpPath)
	if err != nil {
		return err
	}

	items := make([]string, 0, len(al.allowed))
	for item := range al.allowed {
		items = append(items, item)
	}
	sort.Strings(items)

	w := bufio.NewWriter(f)
	for _, item := range items {
		if _, err := w.WriteString(item + "\n"); err != nil {
			_ = f.Close()
			_ = os.Remove(tmpPath)
			return err
		}
	}
	if err := w.Flush(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}

	return os.Rename(tmpPath, al.filePath)
}

// ResolvePublic checks if any user has made `publicRelPath` public in access.txt.
// Returns (ownerUsername, true) if found, without exposing usernames in public URLs.
func (al *AccessList) ResolvePublic(publicRelPath string) (string, bool) {
	al.mu.RLock()
	defer al.mu.RUnlock()

	cleanRel := strings.TrimPrefix(strings.TrimSpace(publicRelPath), "/")
	if cleanRel == "" {
		return "", false
	}

	suffix := "/" + cleanRel
	for entry := range al.allowed {
		if strings.HasSuffix(entry, suffix) {
			owner := strings.TrimSuffix(entry, suffix)
			if owner != "" && !strings.Contains(owner, "/") {
				return owner, true
			}
		}
	}
	return "", false
}

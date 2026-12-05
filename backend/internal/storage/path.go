package storage

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var validIdentRe = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)

func ValidateIdentifier(id string) bool {
	return validIdentRe.MatchString(id)
}

// SafeUserPath resolves a relative path inside data/users/{username}/files
// and rejects path traversal or any symlink component along the path.
func SafeUserPath(dataDir, username, rawRel string) (fullPath string, cleanRel string, err error) {
	if !ValidateIdentifier(username) {
		return "", "", errors.New("invalid username")
	}

	baseRoot := filepath.Join(dataDir, "users", username, "files")
	if err := os.MkdirAll(baseRoot, 0755); err != nil {
		return "", "", err
	}

	cleaned := filepath.ToSlash(filepath.Clean("/" + rawRel))
	cleaned = strings.TrimPrefix(cleaned, "/")
	if cleaned == "." {
		cleaned = ""
	}

	// Block hidden internal folders like .chunks or .thumbs
	for _, part := range strings.Split(cleaned, "/") {
		if part == ".." || strings.HasPrefix(part, ".") {
			return "", "", errors.New("forbidden path segment")
		}
	}

	// Walk each existing component with Lstat to block symlink escape
	cur := baseRoot
	if cleaned != "" {
		for _, part := range strings.Split(cleaned, "/") {
			cur = filepath.Join(cur, part)
			fi, lErr := os.Lstat(cur)
			if lErr != nil {
				if os.IsNotExist(lErr) {
					continue
				}
				return "", "", lErr
			}
			if fi.Mode()&fs.ModeSymlink != 0 {
				return "", "", errors.New("symlinks are not permitted")
			}
		}
	}

	target := filepath.Join(baseRoot, filepath.FromSlash(cleaned))
	return target, cleaned, nil
}

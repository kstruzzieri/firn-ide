package git

import (
	"context"
	"os"
	"path/filepath"
	"strings"
)

// GlobalExcludes is the core.excludesFile of the user or the machine, or git's
// default for it. The file may not exist, and git takes a relative one from the
// top of the repository. An empty result is how git turns the file off.
//
// A repository's own setting does not count, as for ripgrep: it would have Firn
// read a file of the repository's choosing. dir matters only to an includeIf.
// Git is optional: without it, its default place is still named.
func (s *Service) GlobalExcludes(ctx context.Context, dir string) string {
	// "scope NUL value NUL", lowest precedence first. Unset is an error.
	if out, err := s.run(ctx, dir, "config", "--null", "--show-scope", "--type=path", "--get-all", "core.excludesFile"); err == nil {
		file, set := "", false
		for fields := strings.Split(out, "\x00"); len(fields) >= 2; fields = fields[2:] {
			if fields[0] == "system" || fields[0] == "global" {
				file, set = fields[1], true
			}
		}
		if set {
			return file
		}
	}
	config := os.Getenv("XDG_CONFIG_HOME")
	if config == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return ""
		}
		config = filepath.Join(home, ".config")
	}
	return filepath.Join(config, filepath.FromSlash("git/ignore"))
}

package git

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// ExcludeFiles names the ignore files git keeps outside the folders they apply
// to, lowest precedence first: the user's global excludes, and info/exclude
// when dir is in a repository. Git is optional: without it, its default place
// for the global file is still named. The files may not exist.
func (s *Service) ExcludeFiles(ctx context.Context, dir string) []string {
	var global, repository string
	var wg sync.WaitGroup
	wg.Go(func() { global = s.globalExcludes(ctx, dir) })
	if out, err := s.run(ctx, dir, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude"); err == nil {
		repository = outputPath(out)
	}
	wg.Wait()

	var files []string
	for _, file := range []string{global, repository} {
		if filepath.IsAbs(file) {
			files = append(files, file)
		}
	}
	return files
}

// globalExcludes is the core.excludesFile of the user or the machine, or git's
// default for it. A repository's own setting does not count, as for ripgrep: it
// would have Firn read a file of the repository's choosing. An empty value
// turns the file off.
func (s *Service) globalExcludes(ctx context.Context, dir string) string {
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

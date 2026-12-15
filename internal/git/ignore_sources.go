package git

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"firn/internal/filesystem"
)

// IgnoreSources names what git adds to the .gitignore files for dir: the top
// folder of its repository, the user's global excludes and the repository's
// info/exclude. Git is optional: without it, or outside a repository, the rest
// is still named. The files may not exist.
func (s *Service) IgnoreSources(ctx context.Context, dir string) filesystem.IgnoreSources {
	var sources filesystem.IgnoreSources
	var global string
	var wg sync.WaitGroup
	wg.Go(func() { global = s.globalExcludes(ctx, dir) })
	out, err := s.run(ctx, dir, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-path", "info/exclude")
	wg.Wait()

	if global != "" {
		sources.Files = append(sources.Files, global)
	}
	// ponytail: a line break in the repository's own path gives more lines, and
	// the folder is then searched as if outside a repository.
	if lines := strings.Split(outputPath(out), "\n"); err == nil && len(lines) == 2 {
		sources.Top = lines[0]
		sources.Files = append(sources.Files, lines[1])
	}
	return sources
}

// globalExcludes is the user's core.excludesFile, or git's default for it. Only
// the user's own config counts, as for ripgrep: a repository's config naming a
// file would have Firn read it. An empty value turns the file off.
func (s *Service) globalExcludes(ctx context.Context, dir string) string {
	out, err := s.run(ctx, dir, "config", "--global", "--type=path", "--get", "core.excludesFile")
	if err == nil {
		if path := outputPath(out); filepath.IsAbs(path) {
			return path
		}
		return ""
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

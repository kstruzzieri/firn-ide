package git

import (
	"bytes"
	"context"
	"errors"
	"log"
	"os"
	"path/filepath"
	"strings"

	"firn/internal/filesystem"

	"github.com/go-git/gcfg"
)

// GlobalExcludes is the core.excludesFile of the user or the machine, or git's
// default for it. The file may not exist, and git takes a relative one from the
// top of the repository. An empty result is how git turns the file off.
//
// A repository's own setting does not count, as for ripgrep: it would have Firn
// read a file of the repository's choosing. dir matters only to an includeIf.
// Without a supported git, read the user's config as ripgrep used to.
func (s *Service) GlobalExcludes(ctx context.Context, dir string) string {
	home, _ := os.UserHomeDir()
	config := os.Getenv("XDG_CONFIG_HOME")
	if config == "" && home != "" {
		config = filepath.Join(home, ".config")
	}
	var file string
	if config != "" {
		file = filepath.Join(config, filepath.FromSlash("git/ignore"))
	}

	if hostGitCommand(ctx).Err != nil {
		reader := globalConfigReader{home: home, remaining: filesystem.RepoFileLimit}
		if path, set := os.LookupEnv("GIT_CONFIG_GLOBAL"); set {
			return reader.excludes(ctx, path, file, 0)
		}
		if config != "" {
			file = reader.excludes(ctx, filepath.Join(config, filepath.FromSlash("git/config")), file, 0)
		}
		if home != "" {
			file = reader.excludes(ctx, filepath.Join(home, ".gitconfig"), file, 0)
		}
		return file
	}

	// "scope NUL value NUL", lowest precedence first. Unset is an error.
	if out, err := s.run(ctx, dir, "config", "--null", "--show-scope", "--type=path", "--get-all", "core.excludesFile"); err == nil {
		for fields := strings.Split(out, "\x00"); len(fields) >= 2; fields = fields[2:] {
			if fields[0] == "system" || fields[0] == "global" {
				file = fields[1]
			}
		}
	}
	return file
}

// Only user config is consulted here. Git itself handles system config and
// conditional includes when available. All files share one read budget.
type globalConfigReader struct {
	home      string
	remaining int64
}

// excludes applies each setting in order, including an explicit empty value.
// An include is relative to the file that names it. A relative excludesFile
// stays relative for the search rule reader to apply in each repository.
func (r *globalConfigReader) excludes(ctx context.Context, path, previous string, depth int) string {
	const maxIncludeDepth = 10
	if path == "" || depth > maxIncludeDepth || r.remaining <= 0 || ctx.Err() != nil {
		return previous
	}
	data, err := filesystem.ReadFileLinked(filesystem.NewOS(), path, r.remaining)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			log.Printf("firn: cannot read global git config %s: %v", path, err)
		}
		return previous
	}
	r.remaining -= int64(len(data))
	file := previous
	err = gcfg.ReadWithCallback(bytes.NewReader(data), func(section, subsection, key, value string, _ bool) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if subsection != "" {
			return nil
		}
		if tail, ok := strings.CutPrefix(value, "~/"); ok {
			if r.home == "" {
				return nil
			}
			value = filepath.Join(r.home, tail)
		}
		switch {
		case strings.EqualFold(section, "core") && strings.EqualFold(key, "excludesFile"):
			file = value
		case strings.EqualFold(section, "include") && strings.EqualFold(key, "path") && value != "":
			if !filepath.IsAbs(value) {
				value = filepath.Join(filepath.Dir(path), value)
			}
			file = r.excludes(ctx, value, file, depth+1)
		}
		return nil
	})
	if err != nil {
		if ctx.Err() == nil {
			log.Printf("firn: cannot parse global git config %s: %v", path, err)
		}
		return previous
	}
	return file
}

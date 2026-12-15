package filesystem

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"path/filepath"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Limits on the rules one search hands to ripgrep, whose memory grows with
// their number as much as their size: a single ordinary 8 MiB .gitignore took
// it past 5 GB (#741). Real repositories stay far below: 2,000 packages with
// five rules each hold 10,000 rules in about 220 KB.
const (
	searchRuleBytes = 512 << 10
	searchRuleCount = 20_000
	// searchRuleGroup is how many rules share one file. ripgrep passes over a
	// rule it cannot read, but drops a whole file whose rules together compile
	// too large.
	searchRuleGroup = 1_000
)

// SearchRules is every ignore rule that applies to a search of one folder,
// written for ripgrep's --ignore-file, whose rules apply from the folder
// ripgrep runs in.
type SearchRules struct {
	// Base is the folder to run ripgrep in: the highest one that has rules.
	Base string
	// Path names the searched folder from Base: "./", or "./packages/app".
	Path string
	// Groups holds the content of each --ignore-file. Later ones win.
	Groups []string
}

// The kinds of ignore file, lowest precedence first. ripgrep ranks the kind
// before the folder: a top-level .rgignore beats a nested .gitignore.
const (
	kindUser = iota
	kindGitignore
	kindIgnore
	kindRgignore
	searchRuleKinds
)

var searchRuleNames = [searchRuleKinds]string{kindGitignore: ".gitignore", kindIgnore: ".ignore", kindRgignore: ".rgignore"}

// ReadSearchRules gathers the ignore rules for a search of root, so that
// ripgrep opens no ignore file itself: it follows any link, reads without a
// limit and waits on a named pipe (#741). userFiles are the ignore files git
// keeps elsewhere, the global excludes and the repository's info/exclude,
// lowest precedence first; one that does not exist is passed over.
//
// Only regular files within the limits above count. In root and below, a link
// must stay inside root, as in the file tree. Between root and the top of the
// repository it must stay inside the repository. Files further up, and
// userFiles, belong to the user and may lead anywhere. A file left out is
// logged, and its folder is searched without it.
//
// It returns ctx's error once ctx is done, and no other.
func ReadSearchRules(ctx context.Context, fsys FileSystem, root string, includeHidden bool, userFiles []string) (SearchRules, error) {
	root = filepath.Clean(root)
	if resolver, ok := fsys.(linkResolver); ok {
		// The folders above root are those of the folder itself. Windows cannot
		// resolve a path that crosses a junction; that one stays as it is.
		if resolved, err := resolver.EvalSymlinks(root); err == nil {
			root = resolved
		}
	}
	var dirs []string // Every folder from the filesystem's root down to root.
	top := ""         // The nearest one holding .git, as ripgrep finds it: git may be missing, or refuse the repository.
	for dir := root; ; dir = filepath.Dir(dir) {
		dirs = append(dirs, dir)
		if top == "" {
			if _, err := Lstat(fsys, filepath.Join(dir, ".git")); err == nil {
				top = dir
			}
		}
		if dir == filepath.Dir(dir) {
			break
		}
	}
	slices.Reverse(dirs)

	r := searchRuleReader{ctx: ctx, fsys: fsys, root: root, includeHidden: includeHidden}
	linked := func(path string, limit int64) ([]byte, error) { return ReadFileLinked(fsys, path, limit) }
	var scope ruleScope
	inRepository := false
	for _, dir := range dirs {
		inRepository = inRepository || dir == top
		if dir == top || dir == root && top == "" {
			for _, path := range userFiles {
				r.load(kindUser, dir, path, linked, &scope)
			}
		}
		if dir == root {
			break
		}
		read := linked
		if inRepository {
			read = r.within(top)
		}
		// Git applies no .gitignore from above the repository.
		if inRepository || top == "" {
			r.load(kindGitignore, dir, filepath.Join(dir, searchRuleNames[kindGitignore]), read, &scope)
		}
		for _, kind := range []int{kindIgnore, kindRgignore} {
			r.load(kind, dir, filepath.Join(dir, searchRuleNames[kind]), read, &scope)
		}
	}
	if r.base == "" {
		r.base = root
	}
	if err := r.walk(root, scope); err != nil {
		return SearchRules{}, err
	}
	if r.leftOut > 0 {
		log.Printf("firn: searching %s without the rules of %d ignore file(s), first %v", root, r.leftOut, r.firstErr)
	}

	rules := SearchRules{Base: r.base, Path: "./" + r.fromBase(root)}
	for group := range slices.Chunk(slices.Concat(r.lines[:]...), searchRuleGroup) {
		rules.Groups = append(rules.Groups, strings.Join(group, ""))
	}
	return rules, nil
}

type searchRuleReader struct {
	ctx           context.Context
	fsys          FileSystem
	root          string
	includeHidden bool

	base         string   // Set by the first rule: parents are read from the top down.
	opened       []string // The folders from base down to root, as named on disk.
	lines        [searchRuleKinds][]string
	bytes, count int

	leftOut  int
	firstErr error
}

type readRules func(path string, limit int64) ([]byte, error)

func (r *searchRuleReader) within(root string) readRules {
	return func(path string, limit int64) ([]byte, error) { return ReadFileWithin(r.fsys, root, path, limit) }
}

// fromBase is dir from the folder ripgrep runs in, "/"-separated; "" is that
// folder itself.
func (r *searchRuleReader) fromBase(dir string) string {
	rel, err := filepath.Rel(r.base, dir)
	if err != nil || rel == "." {
		return ""
	}
	names := strings.Split(filepath.ToSlash(rel), "/")
	copy(names, r.opened)
	return strings.Join(names, "/")
}

// namesOnDisk is the folders from base down to dir. A case-insensitive disk
// opens a folder by any spelling, but a rule in base names it as it is stored,
// and ripgrep compares exactly.
func (r *searchRuleReader) namesOnDisk(base, dir string) []string {
	var names []string
	for ; dir != base && dir != filepath.Dir(dir); dir = filepath.Dir(dir) {
		name, parent := filepath.Base(dir), filepath.Dir(dir)
		var others []string
		exact := false
		_ = listDir(r.fsys, parent, func(entries []fs.DirEntry) error {
			for _, entry := range entries {
				exact = exact || entry.Name() == name
				if entry.IsDir() && strings.EqualFold(entry.Name(), name) {
					others = append(others, entry.Name())
				}
			}
			return r.ctx.Err()
		})
		// Only a disk that ignores case has no entry by the name it opened.
		if !exact && len(others) == 1 {
			name = others[0]
		}
		names = append(names, name)
	}
	slices.Reverse(names)
	return names
}

// batchedDirReader lists a folder a batch at a time.
type batchedDirReader interface {
	ReadDirBatches(path string, visit func([]fs.DirEntry) error) error
}

// listDir hands visit the entries of path, in batches when the filesystem can:
// a search lists every folder, and one may hold millions of files.
func listDir(fsys FileSystem, path string, visit func([]fs.DirEntry) error) error {
	if reader, ok := fsys.(batchedDirReader); ok {
		return reader.ReadDirBatches(path, visit)
	}
	entries, err := fsys.ReadDir(path)
	if err != nil {
		return err
	}
	return visit(entries)
}

// walk loads the ignore files of dir and the folders below it that ripgrep can
// enter. A folder that cannot be listed adds no rules; ripgrep reports it.
func (r *searchRuleReader) walk(dir string, scope ruleScope) error {
	var found [searchRuleKinds]bool
	var folders []string
	_ = listDir(r.fsys, dir, func(entries []fs.DirEntry) error {
		for _, entry := range entries {
			name := entry.Name()
			if entry.IsDir() {
				if !vcsDirs[name] && (r.includeHidden || !strings.HasPrefix(name, ".")) {
					folders = append(folders, name)
				}
				continue
			}
			for kind, ignoreFile := range searchRuleNames {
				// Any case, because a case-insensitive disk opens the file by any.
				if strings.EqualFold(name, ignoreFile) {
					found[kind] = true
				}
			}
		}
		return r.ctx.Err()
	})
	for kind, name := range searchRuleNames {
		if found[kind] {
			r.load(kind, dir, filepath.Join(dir, name), r.within(r.root), &scope)
		}
	}
	slices.Sort(folders) // So that the same files are left out at a limit.
	for _, name := range folders {
		if err := r.ctx.Err(); err != nil {
			return err
		}
		if folder := filepath.Join(dir, name); !scope.ignores(folder) {
			if err := r.walk(folder, scope); err != nil {
				return err
			}
		}
	}
	return r.ctx.Err()
}

// load adds the rules of one ignore file, which apply below dir, to the result
// and to scope. A file that cannot be read, or that would pass a limit, is left
// out whole: half of one could keep a rule and lose the exception after it.
func (r *searchRuleReader) load(kind int, dir, path string, read readRules, scope *ruleScope) {
	data, err := read(path, int64(searchRuleBytes-r.bytes))
	if errors.Is(err, fs.ErrNotExist) {
		return
	}
	var lines []string
	var rules []searchRule
	if err == nil {
		lines, rules, err = r.parse(dir, string(data))
	}
	if err != nil {
		if r.leftOut++; r.firstErr == nil {
			r.firstErr = fmt.Errorf("%s: %w", path, err)
		}
		return
	}
	if len(lines) == 0 {
		return
	}
	if r.base == "" {
		r.base = dir
		r.opened = r.namesOnDisk(dir, r.root)
	}
	r.lines[kind] = append(r.lines[kind], lines...)
	// Clipped, so that sibling folders do not write into one array.
	scope[kind] = append(slices.Clip(scope[kind]), rules...)
}

// parse returns the rules in data, each as a line for ripgrep and as a rule for
// the walk, and counts them toward the limits.
func (r *searchRuleReader) parse(dir, data string) ([]string, []searchRule, error) {
	prefix := ""
	if r.base != "" && r.base != dir {
		prefix = "/" + oneLine(globEscaper.Replace(r.fromBase(dir)))
	}
	under := strings.TrimSuffix(filepath.ToSlash(dir), "/") + "/"

	var lines []string
	var rules []searchRule
	size := 0
	for line := range strings.SplitSeq(strings.TrimPrefix(data, "\xef\xbb\xbf"), "\n") {
		line = trimGitignoreLine(line)
		if strings.HasPrefix(line, "#") {
			continue
		}
		rule := searchRule{under: under}
		line, rule.negated = strings.CutPrefix(line, "!")
		line, rule.anchored = strings.CutPrefix(line, "/")
		if line == "" {
			continue
		}
		rule.name = strings.TrimSuffix(line, "/")
		rule.anchored = rule.anchored || strings.Contains(rule.name, "/")
		// Before version 16 ripgrep trims more than spaces from the end.
		rule.unsure = strings.ContainsAny(rule.name, globChars) || strings.TrimRightFunc(line, unicode.IsSpace) != line

		// Starting with "/", no line can become a comment or an exception.
		text := prefix + "/"
		if !rule.anchored {
			text += "**/"
		}
		text += oneLine(line) + "\n"
		if rule.negated {
			text = "!" + text
		}
		size += len(text)
		if r.bytes+size > searchRuleBytes || r.count+len(lines) >= searchRuleCount {
			return nil, nil, fmt.Errorf("%w: a search takes %d rules in %d bytes", ErrFileTooLarge, searchRuleCount, searchRuleBytes)
		}
		lines = append(lines, text)
		rules = append(rules, rule)
	}
	// Comments count too, so that they cannot add up to more than the limit.
	r.bytes += max(size, len(data))
	r.count += len(lines)
	return lines, rules, nil
}

const globChars = `*?[]{}\`

var globEscaper = strings.NewReplacer(`*`, `\*`, `?`, `\?`, `[`, `\[`, `]`, `\]`, `{`, `\{`, `}`, `\}`, `\`, `\\`)

// oneLine keeps s on one line of valid UTF-8. A folder name may hold a line
// break, which would start a rule of its own, and ripgrep 13 to 15 stop reading
// a file at the first invalid byte. Each such byte becomes "?", which matches
// it; so can another single byte, at worst hiding a sibling that differs there.
func oneLine(s string) string {
	if utf8.ValidString(s) && !strings.ContainsAny(s, "\n\r\x00") {
		return s
	}
	var b strings.Builder
	for i := 0; i < len(s); {
		r, size := utf8.DecodeRuneInString(s[i:])
		if r == utf8.RuneError && size == 1 || r == '\n' || r == '\r' || r == 0 {
			b.WriteByte('?')
		} else {
			b.WriteString(s[i : i+size])
		}
		i += size
	}
	return b.String()
}

// searchRule is what the walk needs to know of a rule.
type searchRule struct {
	under    string // The rule's folder, "/"-separated and ending in "/".
	name     string // The pattern, without "!" and the slashes around it.
	negated  bool
	anchored bool
	unsure   bool // Versions of ripgrep, or ripgrep and Firn, may read it differently.
}

// ruleScope holds, by kind, the rules from a folder and those above it.
type ruleScope [searchRuleKinds][]searchRule

// ignores reports whether ripgrep is certain to skip the folder at path, which
// lies below every rule's folder. Only plain names are judged: the tree's
// matcher and ripgrep read some wildcards differently ("?" against "é"), and
// skipping a folder ripgrep enters would lose the rules in it. Entering one it
// skips costs time, and room for rules that have no effect.
func (s *ruleScope) ignores(path string) bool {
	path = filepath.ToSlash(path)
	base := path[strings.LastIndexByte(path, '/')+1:]
	for _, rules := range slices.Backward(s[:]) {
		for i := len(rules) - 1; i >= 0; i-- {
			rule := &rules[i]
			if rule.unsure {
				if rule.negated {
					return false // It may bring the folder back.
				}
				continue
			}
			name := base
			if rule.anchored {
				name = path[len(rule.under):]
			}
			if name == rule.name {
				return !rule.negated
			}
		}
	}
	return false
}

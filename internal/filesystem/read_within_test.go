package filesystem

import (
	"bytes"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"testing"
)

const withinLimit = 64

// readRecorder is the real filesystem, noting each path handed to either reader:
// an error alone would not prove a refused file was never opened.
type readRecorder struct {
	*OS
	reads []string
}

func (r *readRecorder) ReadFileLimited(path string, limit int64) ([]byte, fs.FileInfo, error) {
	r.reads = append(r.reads, path)
	return r.OS.ReadFileLimited(path, limit)
}

func (r *readRecorder) ReadFile(path string) ([]byte, error) {
	r.reads = append(r.reads, path)
	return r.OS.ReadFile(path)
}

func writeWithin(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func linkWithin(t *testing.T, target, link string) {
	t.Helper()
	requireSymlinks(t)
	if err := os.MkdirAll(filepath.Dir(link), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
}

func TestReadFileWithinReadsFilesInsideRoot(t *testing.T) {
	for _, tc := range []struct {
		name  string
		setup func(t *testing.T, root string) (openedRoot, path string)
	}{
		{"plain file", func(t *testing.T, root string) (string, string) {
			writeWithin(t, filepath.Join(root, "Makefile"), "body")
			return root, filepath.Join(root, "Makefile")
		}},
		{"relative link that climbs to another folder", func(t *testing.T, root string) (string, string) {
			writeWithin(t, filepath.Join(root, "Makefile"), "body")
			link := filepath.Join(root, "packages", "web", "Makefile")
			linkWithin(t, filepath.Join("..", "..", "Makefile"), link)
			return root, link
		}},
		{"absolute link", func(t *testing.T, root string) (string, string) {
			writeWithin(t, filepath.Join(root, "build", "Makefile"), "body")
			linkWithin(t, filepath.Join(root, "build", "Makefile"), filepath.Join(root, "Makefile"))
			return root, filepath.Join(root, "Makefile")
		}},
		{"root that is itself a link", func(t *testing.T, root string) (string, string) {
			writeWithin(t, filepath.Join(root, "Makefile"), "body")
			opened := filepath.Join(t.TempDir(), "opened")
			linkWithin(t, root, opened)
			return opened, filepath.Join(opened, "Makefile")
		}},
		{"absolute link that spells root in another case", func(t *testing.T, root string) (string, string) {
			writeWithin(t, filepath.Join(root, "Repo", "base"), "body")
			if _, err := os.Stat(filepath.Join(root, "rEPO")); err != nil {
				t.Skip("this volume is case-sensitive")
			}
			linkWithin(t, filepath.Join(root, "rEPO", "base"), filepath.Join(root, "Repo", "Makefile"))
			return filepath.Join(root, "Repo"), filepath.Join(root, "Repo", "Makefile")
		}},
		{"name that starts with two dots", func(t *testing.T, root string) (string, string) {
			writeWithin(t, filepath.Join(root, "..shared", "Makefile"), "body")
			linkWithin(t, filepath.Join("..shared", "Makefile"), filepath.Join(root, "Makefile"))
			return root, filepath.Join(root, "Makefile")
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root, path := tc.setup(t, t.TempDir())
			data, err := ReadFileWithin(NewOS(), root, path, withinLimit)
			if err != nil || string(data) != "body" {
				t.Fatalf("ReadFileWithin = %q, %v; want body, nil", data, err)
			}
		})
	}
}

func TestReadFileWithinNeverOpensAFileOutsideRoot(t *testing.T) {
	for _, tc := range []struct {
		name  string
		setup func(t *testing.T, base, root string) string
	}{
		{"link to a file outside", func(t *testing.T, base, root string) string {
			writeWithin(t, filepath.Join(base, "outside", "Makefile"), "secret")
			linkWithin(t, filepath.Join(base, "outside", "Makefile"), filepath.Join(root, "Makefile"))
			return filepath.Join(root, "Makefile")
		}},
		{"parent folder linked outside", func(t *testing.T, base, root string) string {
			writeWithin(t, filepath.Join(base, "outside", "Makefile"), "secret")
			linkWithin(t, filepath.Join(base, "outside"), filepath.Join(root, "web"))
			return filepath.Join(root, "web", "Makefile")
		}},
		{"link through another link", func(t *testing.T, base, root string) string {
			writeWithin(t, filepath.Join(base, "outside", "Makefile"), "secret")
			linkWithin(t, filepath.Join(base, "outside", "Makefile"), filepath.Join(root, "hop"))
			linkWithin(t, "hop", filepath.Join(root, "Makefile"))
			return filepath.Join(root, "Makefile")
		}},
		{"sibling folder whose name starts with root's", func(t *testing.T, base, root string) string {
			writeWithin(t, filepath.Join(root+"-other", "Makefile"), "secret")
			linkWithin(t, filepath.Join(root+"-other", "Makefile"), filepath.Join(root, "Makefile"))
			return filepath.Join(root, "Makefile")
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			base := t.TempDir()
			root := filepath.Join(base, "repo")
			if err := os.MkdirAll(root, 0o755); err != nil {
				t.Fatal(err)
			}
			path := tc.setup(t, base, root)
			fsys := &readRecorder{OS: NewOS()}
			data, err := ReadFileWithin(fsys, root, path, withinLimit)
			if !errors.Is(err, ErrOutsideRoot) || !errors.Is(err, ErrUnsafePath) || data != nil {
				t.Fatalf("ReadFileWithin = %q, %v; want nil, ErrOutsideRoot", data, err)
			}
			if len(fsys.reads) != 0 {
				t.Fatalf("opened %q, want nothing opened", fsys.reads)
			}
		})
	}
}

func TestReadFileWithinKeepsBoundedReaderRefusals(t *testing.T) {
	root := t.TempDir()
	writeWithin(t, filepath.Join(root, "full"), string(make([]byte, withinLimit)))
	writeWithin(t, filepath.Join(root, "over"), string(make([]byte, withinLimit+1)))
	if err := os.Mkdir(filepath.Join(root, "dir"), 0o755); err != nil {
		t.Fatal(err)
	}

	if data, err := ReadFileWithin(NewOS(), root, filepath.Join(root, "full"), withinLimit); err != nil || len(data) != withinLimit {
		t.Errorf("file at the limit = %d bytes, %v; want %d, nil", len(data), err, withinLimit)
	}
	if _, err := ReadFileWithin(NewOS(), root, filepath.Join(root, "over"), withinLimit); !errors.Is(err, ErrFileTooLarge) {
		t.Errorf("file over the limit: %v, want ErrFileTooLarge", err)
	}
	if _, err := ReadFileWithin(NewOS(), root, filepath.Join(root, "dir"), withinLimit); !errors.Is(err, ErrPathTypeMismatch) {
		t.Errorf("directory: %v, want ErrPathTypeMismatch", err)
	}
	if _, err := ReadFileWithin(NewOS(), root, filepath.Join(root, "absent"), withinLimit); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("missing file: %v, want ErrNotExist", err)
	}
}

// A filesystem that cannot resolve links, such as Mock, has none to follow.
func TestReadFileWithinReadsFilesystemsWithoutLinks(t *testing.T) {
	root := t.TempDir()
	writeWithin(t, filepath.Join(root, "real"), "body")
	mock := &Mock{
		StatFunc:     func(string) (fs.FileInfo, error) { return os.Stat(filepath.Join(root, "real")) },
		ReadFileFunc: func(string) ([]byte, error) { return []byte("body"), nil },
	}
	data, err := ReadFileWithin(mock, "/repo", "/repo/Makefile", withinLimit)
	if err != nil || string(data) != "body" {
		t.Fatalf("ReadFileWithin = %q, %v; want body, nil", data, err)
	}
}

// The folder walk that decides containment only means something for an absolute
// path: from ../shared it would reach "." by way of "..".
func TestReadFileWithinRefusesLinksUnderARelativeRoot(t *testing.T) {
	base := t.TempDir()
	writeWithin(t, filepath.Join(base, "shared", "Makefile"), "secret")
	linkWithin(t, filepath.Join("..", "shared", "Makefile"), filepath.Join(base, "repo", "Makefile"))
	t.Chdir(filepath.Join(base, "repo"))

	if data, err := ReadFileWithin(NewOS(), ".", "Makefile", withinLimit); !errors.Is(err, ErrOutsideRoot) || data != nil {
		t.Fatalf("ReadFileWithin = %q, %v; want nil, ErrOutsideRoot", data, err)
	}
}

// decoratedFS reports every file as a Windows cloud placeholder reads: the
// bounded reader hands back its ModeIrregular metadata and refuses it, while an
// ordinary open works.
type decoratedFS struct {
	*OS
	size int64
}

func (d decoratedFS) ReadFileLimited(path string, _ int64) ([]byte, fs.FileInfo, error) {
	return nil, &mockFileInfo{mode: fs.ModeIrregular, size: d.size}, ErrPathTypeMismatch
}

// Windows gives a OneDrive file a reparse point, and Go calls it irregular. It
// is still the file itself, and projects are kept in OneDrive folders.
func TestReadFileWithinReadsCloudPlaceholders(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "Makefile")
	writeWithin(t, path, "body")

	if data, err := ReadFileWithin(decoratedFS{NewOS(), 4}, root, path, withinLimit); err != nil || string(data) != "body" {
		t.Errorf("placeholder = %q, %v; want body, nil", data, err)
	}
	if data, err := ReadFileWithin(decoratedFS{NewOS(), withinLimit + 1}, root, path, withinLimit); !errors.Is(err, ErrFileTooLarge) || data != nil {
		t.Errorf("placeholder over the limit = %q, %v; want ErrFileTooLarge", data, err)
	}
	writeWithin(t, path, string(make([]byte, withinLimit+1)))
	if data, err := ReadFileWithin(decoratedFS{NewOS(), 4}, root, path, withinLimit); !errors.Is(err, ErrFileTooLarge) || data != nil {
		t.Errorf("placeholder that grew = %d bytes, %v; want ErrFileTooLarge", len(data), err)
	}
}

type cloudStreamFS struct {
	decoratedFS
	stream *bytes.Reader
}

func (c cloudStreamFS) openCloudFile(string) (io.ReadCloser, error) {
	return io.NopCloser(c.stream), nil
}

// The placeholder's recorded size can be stale by the time the cloud provider
// supplies the contents. Check how much was read as well as the returned error.
func TestCloudPlaceholderGrowthStopsAtLimitPlusOne(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "Makefile")
	writeWithin(t, path, "body")
	stream := bytes.NewReader(make([]byte, 4*withinLimit))
	cloud := cloudStreamFS{decoratedFS{NewOS(), 4}, stream}
	data, err := ReadFileWithin(cloud, root, path, withinLimit)
	if !errors.Is(err, ErrFileTooLarge) || data != nil {
		t.Fatalf("placeholder that grew = %d bytes, %v; want nil, ErrFileTooLarge", len(data), err)
	}
	if n := stream.Size() - int64(stream.Len()); n != withinLimit+1 {
		t.Errorf("read %d bytes, want %d", n, withinLimit+1)
	}
}

func TestReadFileLinkedFollowsLinksAnywhere(t *testing.T) {
	base := t.TempDir()
	writeWithin(t, filepath.Join(base, "shared", "pyproject.toml"), "body")
	writeWithin(t, filepath.Join(base, "shared", "over"), string(make([]byte, withinLimit+1)))
	linkWithin(t, filepath.Join(base, "shared", "pyproject.toml"), filepath.Join(base, "repo", "file"))
	linkWithin(t, filepath.Join(base, "shared"), filepath.Join(base, "repo", "dir"))
	linkWithin(t, "nowhere", filepath.Join(base, "repo", "dangling"))

	for _, name := range []string{"file", filepath.Join("dir", "pyproject.toml")} {
		data, err := ReadFileLinked(NewOS(), filepath.Join(base, "repo", name), withinLimit)
		if err != nil || string(data) != "body" {
			t.Errorf("%s = %q, %v; want body, nil", name, data, err)
		}
	}
	for name, want := range map[string]error{
		filepath.Join("dir", "over"): ErrFileTooLarge,
		"dir":                        ErrPathTypeMismatch,
		"dangling":                   fs.ErrNotExist,
		"absent":                     fs.ErrNotExist,
	} {
		if _, err := ReadFileLinked(NewOS(), filepath.Join(base, "repo", name), withinLimit); !errors.Is(err, want) {
			t.Errorf("%s: %v, want %v", name, err, want)
		}
	}
}

// junctionFS resolves links as Windows does below a junction: the file opens,
// but EvalSymlinks says it does not exist.
type junctionFS struct{ *OS }

func (junctionFS) EvalSymlinks(string) (string, error) { return "", fs.ErrNotExist }

func (j junctionFS) Stat(path string) (fs.FileInfo, error) {
	if filepath.Base(path) == "denied" {
		return nil, fs.ErrPermission
	}
	return j.OS.Stat(path)
}

// Callers skip a missing file without a word, so a file that is there but cannot
// be resolved must not look missing.
func TestUnresolvableLinkIsRefusedNotMissing(t *testing.T) {
	root := t.TempDir()
	writeWithin(t, filepath.Join(root, "real"), "body")
	linkWithin(t, "real", filepath.Join(root, "link"))
	linkWithin(t, "real", filepath.Join(root, "denied"))
	linkWithin(t, "nowhere", filepath.Join(root, "dangling"))

	for reader, read := range map[string]func(path string) ([]byte, error){
		"ReadFileWithin": func(path string) ([]byte, error) { return ReadFileWithin(junctionFS{NewOS()}, root, path, withinLimit) },
		"ReadFileLinked": func(path string) ([]byte, error) { return ReadFileLinked(junctionFS{NewOS()}, path, withinLimit) },
	} {
		if _, err := read(filepath.Join(root, "link")); !errors.Is(err, ErrSymlinkRefused) || errors.Is(err, fs.ErrNotExist) {
			t.Errorf("%s: %v, want ErrSymlinkRefused and not ErrNotExist", reader, err)
		}
		if _, err := read(filepath.Join(root, "denied")); !errors.Is(err, fs.ErrPermission) {
			t.Errorf("%s denied: %v, want ErrPermission", reader, err)
		}
		if _, err := read(filepath.Join(root, "dangling")); !errors.Is(err, fs.ErrNotExist) {
			t.Errorf("%s dangling: %v, want ErrNotExist", reader, err)
		}
	}
}

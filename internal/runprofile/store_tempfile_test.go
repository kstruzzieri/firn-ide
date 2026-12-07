package runprofile

import (
	"errors"
	"firn/internal/filesystem"
	"os"
	"path/filepath"
	"testing"
)

// noDirSyncFS is a filesystem that cannot sync a directory.
type noDirSyncFS struct{ *filesystem.OS }

func (noDirSyncFS) SyncDir(string) error { return errors.New("directory sync not supported") }

// The store has never fsynced its files. A directory sync failing after the
// rename would report a written file as unsaved and refuse the next save as
// changed on disk.
func TestStorePersistDoesNotSyncDirectory(t *testing.T) {
	root := latchRepo(t)
	s := NewStore(noDirSyncFS{filesystem.NewOS()}, root)
	if _, err := s.Load(); err != nil {
		t.Fatalf("Load: %v", err)
	}
	for i := 0; i < 2; i++ {
		if err := s.Save(latchUserProfile()); err != nil {
			t.Fatalf("save %d: %v", i+1, err)
		}
	}
	if err := s.RecordRun("anything", 42); err != nil {
		t.Fatalf("RecordRun: %v", err)
	}
}

// A workspace's .firn folder comes from the repository, so a name the store
// writes through must not already exist there. A link committed at the old
// fixed temp name must stay untouched, and so must the file it points to.
func TestStorePersistIgnoresExistingFileAtTempName(t *testing.T) {
	for _, tc := range []struct {
		name  string
		file  string
		write func(*Store) error
	}{
		{"profiles", profilesFileName, func(s *Store) error { return s.Save(latchUserProfile()) }},
		{"recency", recencyFileName, func(s *Store) error { return s.RecordRun("anything", 42) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := latchRepo(t)
			outside := filepath.Join(t.TempDir(), "outside.txt")
			if err := os.WriteFile(outside, []byte("keep me\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			link := filepath.Join(root, tc.file+".tmp")
			if err := os.Symlink(outside, link); err != nil {
				t.Skipf("cannot create a symlink here: %v", err)
			}

			s := NewStore(filesystem.NewOS(), root)
			if _, err := s.Load(); err != nil {
				t.Fatalf("Load: %v", err)
			}
			if err := tc.write(s); err != nil {
				t.Fatalf("write: %v", err)
			}

			if got, err := os.ReadFile(outside); err != nil || string(got) != "keep me\n" {
				t.Fatalf("file behind the temp-name link changed: %q, %v", got, err)
			}
			if target, err := os.Readlink(link); err != nil || target != outside {
				t.Fatalf("temp-name link changed: %q, %v", target, err)
			}
			info, err := os.Lstat(filepath.Join(root, tc.file))
			if err != nil {
				t.Fatal(err)
			}
			if !info.Mode().IsRegular() {
				t.Fatalf("%s is %v, want a regular file", tc.file, info.Mode())
			}
		})
	}
}

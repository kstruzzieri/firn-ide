package runprofile

import (
	"firn/internal/filesystem"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func writeDetectFile(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

// linkDetectFile skips where the host withholds symlink creation (Windows
// without Developer Mode); see filesystem's requireSymlinks.
func linkDetectFile(t *testing.T, target, link string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(link), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, link); err != nil {
		t.Skipf("symlink creation is unavailable: %v", err)
	}
}

func loadRealProject(t *testing.T, root string) *ProjectRunProfileManager {
	t.Helper()
	m := NewProjectManager(filesystem.NewOS(), root)
	if err := m.Load(); err != nil {
		t.Fatal(err)
	}
	return m
}

func loadedNames(m *ProjectRunProfileManager) string {
	var names []string
	for _, p := range m.GetAllProfiles() {
		names = append(names, p.Name)
	}
	return strings.Join(names, ", ")
}

// A repository may keep one manifest and link it from its packages. The link
// leaves the workspace it sits in, but not the folder the user opened.
func TestDetectionLinkWithinOpenedFolderIsRead(t *testing.T) {
	root := t.TempDir()
	writeDetectFile(t, filepath.Join(root, "Makefile"), "shared-target:\n")
	writeDetectFile(t, filepath.Join(root, "config", "base.json"), `{"scripts":{"shared-script":"x"}}`)
	linkDetectFile(t, filepath.Join("..", "..", "Makefile"), filepath.Join(root, "packages", "web", "Makefile"))
	linkDetectFile(t, filepath.Join("..", "..", "config", "base.json"), filepath.Join(root, "packages", "web", "package.json"))

	m := loadRealProject(t, root)
	for _, name := range []string{"make shared-target", "npm run shared-script"} {
		found := false
		for _, p := range m.GetAllProfiles() {
			found = found || (p.Name == name && p.WorkspaceRelDir == "packages/web")
		}
		if !found {
			t.Errorf("packages/web has no %q; profiles: %s", name, loadedNames(m))
		}
	}
	if w := m.Snapshot().LoadWarnings; len(w) != 0 {
		t.Errorf("want no notice, got %q", w)
	}
}

func TestDetectionLinkOutsideOpenedFolderIsRefusedAndShown(t *testing.T) {
	for _, tc := range []struct{ name, body string }{
		{"package.json", `{"scripts":{"outside":"x"}}`},
		{"Makefile", "outside:\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root, outside := t.TempDir(), t.TempDir()
			target := filepath.Join(outside, "target")
			writeDetectFile(t, target, tc.body)
			linkDetectFile(t, target, filepath.Join(root, tc.name))
			writeDetectFile(t, filepath.Join(root, "go.mod"), "module x\n")

			m := loadRealProject(t, root)
			names := loadedNames(m)
			if strings.Contains(names, "outside") {
				t.Errorf("a profile came from the outside file: %s", names)
			}
			if !strings.Contains(names, "go test") {
				t.Errorf("the rest of the folder was not detected: %s", names)
			}
			w := m.Snapshot().LoadWarnings
			want := `workspace "Go": ` + tc.name + " was not read because it leads outside the opened folder; "
			if len(w) != 1 || !strings.HasPrefix(w[0], want) {
				t.Errorf("notice = %q, want one starting %q", w, want)
			}
		})
	}
}

// A branch checkout can replace a detected folder with a link. The next
// re-detection must not follow it.
func TestDetectionLinkReplacingWorkspaceFolderIsRefused(t *testing.T) {
	root, outside := t.TempDir(), t.TempDir()
	pkg := filepath.Join(root, "web", "package.json")
	writeDetectFile(t, pkg, `{"scripts":{"inside":"x"}}`)
	writeDetectFile(t, filepath.Join(outside, "package.json"), `{"scripts":{"outside":"x"}}`)
	m := loadRealProject(t, root)

	if err := os.RemoveAll(filepath.Join(root, "web")); err != nil {
		t.Fatal(err)
	}
	linkDetectFile(t, outside, filepath.Join(root, "web"))
	if !m.HandleFileChange(pkg) {
		t.Fatal("the change was not handled")
	}
	if names := loadedNames(m); strings.Contains(names, "outside") {
		t.Errorf("a profile came from the outside file: %s", names)
	}
	if w := m.Snapshot().LoadWarnings; len(w) != 1 || !strings.Contains(w[0], "leads outside the opened folder") {
		t.Errorf("notice = %q, want one refusal", w)
	}
}

// When the folder itself is the problem, every manifest name fails alike, whether
// or not such a file was ever there. Naming them all would bury the panel.
func TestDetectionFolderReplacedByFileIsOnlyLogged(t *testing.T) {
	root := t.TempDir()
	pkg := filepath.Join(root, "web", "package.json")
	writeDetectFile(t, pkg, `{"scripts":{"dev":"x"}}`)
	m := loadRealProject(t, root)
	if err := os.RemoveAll(filepath.Join(root, "web")); err != nil {
		t.Fatal(err)
	}
	writeDetectFile(t, filepath.Join(root, "web"), "now a file")
	if !m.HandleFileChange(pkg) {
		t.Fatal("the change was not handled")
	}

	if w := m.Snapshot().LoadWarnings; len(w) != 0 {
		t.Errorf("want no notice, got %q", w)
	}
	if names := loadedNames(m); names != "" {
		t.Errorf("profiles outlived their folder: %s", names)
	}
	// Windows reports the file in the way as a missing path, like any absent
	// manifest, so there is nothing to log there.
	if w := m.Warnings(); runtime.GOOS != "windows" && !hasWarningContaining(w, "cannot access package.json") {
		t.Errorf("log = %q, want the failure in it", w)
	}
}

// A link that cannot be followed at all is still a manifest the user can see in
// the folder, so it is named like any other refusal.
func TestDetectionLinkToItselfIsShown(t *testing.T) {
	root := t.TempDir()
	linkDetectFile(t, "Makefile", filepath.Join(root, "Makefile"))
	if w := loadRealProject(t, root).Snapshot().LoadWarnings; len(w) != 1 || !strings.Contains(w[0], "cannot access Makefile") {
		t.Errorf("notice = %q, want one naming Makefile", w)
	}
}

// A link to nothing is a missing manifest, as before.
func TestDetectionLinkToNothingIsSilent(t *testing.T) {
	root := t.TempDir()
	linkDetectFile(t, "absent", filepath.Join(root, "Makefile"))
	if w := loadRealProject(t, root).Snapshot().LoadWarnings; len(w) != 0 {
		t.Errorf("want no notice, got %q", w)
	}
}

func TestDetectionNoticeNamesOversizedManifestAndClears(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "Makefile")
	over := "big:\n" + strings.Repeat("#", int(filesystem.RepoFileLimit))
	writeDetectFile(t, path, over)
	m := loadRealProject(t, root)

	w := m.Snapshot().LoadWarnings
	if want := "Makefile was not read because it is larger than 8 MiB"; len(w) != 1 || !strings.Contains(w[0], want) {
		t.Fatalf("notice = %q, want one containing %q", w, want)
	}
	if got := m.Warnings(); len(got) != 1 {
		t.Errorf("Warnings() = %q, want the refusal once", got)
	}

	// The watcher re-detects after an edit, so the notice goes without Reload.
	writeDetectFile(t, path, "small:\n")
	m.HandleFileChange(path)
	if w := m.Snapshot().LoadWarnings; len(w) != 0 {
		t.Errorf("the notice outlived the fix: %q", w)
	}

	writeDetectFile(t, path, over)
	m.HandleFileChange(path)
	writeDetectFile(t, path, "small:\n")
	if err := m.Load(); err != nil {
		t.Fatal(err)
	}
	if w := m.Snapshot().LoadWarnings; len(w) != 0 {
		t.Errorf("the notice outlived Reload: %q", w)
	}
	if names := loadedNames(m); !strings.Contains(names, "make small") {
		t.Errorf("the fixed Makefile was not detected: %s", names)
	}
}

// unresolvableFS resolves links as Windows does where a junction is on the way.
type unresolvableFS struct{ *filesystem.OS }

func (unresolvableFS) EvalSymlinks(string) (string, error) { return "", os.ErrNotExist }

func TestDetectionNoticeExplainsAnUnresolvableLink(t *testing.T) {
	root := t.TempDir()
	writeDetectFile(t, filepath.Join(root, "rules.mk"), "build:\n")
	linkDetectFile(t, "rules.mk", filepath.Join(root, "Makefile"))

	m := NewProjectManager(unresolvableFS{filesystem.NewOS()}, root)
	if err := m.Load(); err != nil {
		t.Fatal(err)
	}
	w := m.Snapshot().LoadWarnings
	if want := "Makefile was not read because it is reached through a link or junction Firn cannot resolve"; len(w) != 1 || !strings.Contains(w[0], want) {
		t.Errorf("notice = %q, want one containing %q", w, want)
	}
}

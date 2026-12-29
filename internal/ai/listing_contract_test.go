package ai

import (
	"encoding/json"
	"go/ast"
	"go/parser"
	"go/token"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// Pin both the selected module and the complete closed vocabulary. A new
// upstream code must have reviewed wording on both sides of the bridge.
func TestListingVocabularyPinned(t *testing.T) {
	const mod = "github.com/kstruzzieri/go-llm"
	raw, err := exec.CommandContext(t.Context(), "go", "list", "-m", "-json", mod).Output()
	if err != nil {
		t.Fatal(err)
	}
	var selected struct {
		Version, Dir string
		Replace      *json.RawMessage
	}
	if json.Unmarshal(raw, &selected) != nil || selected.Version != "v0.10.1-0.20261229163828-b5f81bcc3a6e" || selected.Replace != nil {
		t.Fatal("review listing reasons and the private digest partition against the selected go-llm module")
	}
	paths, err := filepath.Glob(filepath.Join(selected.Dir, "configview", "*.go"))
	if err != nil {
		t.Fatal(err)
	}
	var codes []string
	for _, path := range paths {
		if strings.HasSuffix(path, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(token.NewFileSet(), path, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		for _, d := range file.Decls {
			decl, ok := d.(*ast.GenDecl)
			if !ok || decl.Tok != token.CONST {
				continue
			}
			for _, spec := range decl.Specs {
				v := spec.(*ast.ValueSpec)
				for i, id := range v.Names {
					if !strings.HasPrefix(id.Name, "Listing") {
						continue
					}
					if i >= len(v.Values) {
						t.Fatal("review nonliteral listing code", id.Name)
					}
					lit, ok := v.Values[i].(*ast.BasicLit)
					if !ok || lit.Kind != token.STRING {
						t.Fatal("review non-string listing code", id.Name)
					}
					code, err := strconv.Unquote(lit.Value)
					if err != nil {
						t.Fatal(err)
					}
					codes = append(codes, code)
				}
			}
		}
	}
	slices.Sort(codes)
	expected := slices.Clone(listingReasons)
	slices.Sort(expected)
	if !slices.Equal(codes, expected) {
		t.Fatal("upstream listing code set changed")
	}
	raw, err = os.ReadFile("testdata/listing_reasons.json")
	var words map[string]string
	if err != nil || json.Unmarshal(raw, &words) != nil {
		t.Fatal("cannot read listing wording")
	}
	codes = append(codes, "save_failed", "no_result")
	slices.Sort(codes)
	if !slices.Equal(codes, slices.Sorted(maps.Keys(words))) {
		t.Fatal("Go and frontend listing reasons differ")
	}
	for _, v := range words {
		if strings.TrimSpace(v) == "" {
			t.Fatal("missing wording")
		}
	}
}

func TestListingPresetPairsAndNoList(t *testing.T) {
	seen := map[[2]string]bool{}
	for _, p := range listingPresets() {
		if p.Endpoint == "" {
			continue
		}
		key := [2]string{p.Endpoint, p.Format}
		canonical, _, err := NormalizeEndpoint(p.Endpoint)
		if err != nil || canonical != p.Endpoint || seen[key] || listingKind(p.Endpoint, p.Format) != p.Listing {
			t.Fatal("preset pairing is ambiguous or noncanonical", key)
		}
		seen[key] = true
	}
	if len(seen) == 0 || listingKind(listingEndpoint, "openai-compat") != "unknown" {
		t.Fatal("missing preset data")
	}
	orig := listingPresets
	listingPresets = func() []listingPreset {
		return []listingPreset{{Endpoint: listingEndpoint, Format: "openai-compat", Listing: "none"}}
	}
	t.Cleanup(func() { listingPresets = orig })
	if validateChange(addListedProvider("renamed", listingEndpoint, "openai-compat")) == nil {
		t.Error("forged opt-in accepted for no-list target")
	}
	h := newApplyHarness(t, strings.ReplaceAll(applyTargetConfigJSON, "https://api.example.com/v1", listingEndpoint))
	p, err := h.svc.Settings()
	if err != nil || listingRow(t, &p, "remote").ListingState != "no_list" {
		t.Fatal("missing no-list state")
	}
	refreshRow(t, h, RefreshProviderModelsRequest{Provider: "remote", Revision: p.Revision}, "conflict")
}

func TestListingWireRejectsSuppliedEndpointAndEmptyConfirmation(t *testing.T) {
	for _, raw := range []string{`{"challengeToken":null}`, `{"challengeToken":""}`, `{"endpoint":"https://example.org"}`, `{"key":"anything"}`} {
		var req RefreshProviderModelsRequest
		if json.Unmarshal([]byte(raw), &req) == nil {
			t.Error("accepted malformed request")
		}
	}
}

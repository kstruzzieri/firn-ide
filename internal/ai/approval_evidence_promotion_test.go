package ai

import "testing"

func TestApprovalEvidenceNoPromotionFromModelOrPreview(t *testing.T) {
	ws, root := evidenceWorkspace(t)
	for _, raw := range []string{
		`{"id":"id","path":"name"}`,
		`{"id":"id","path":"name","preview":"+ simulated capture","mode":"0600","hash":"a"}`,
	} {
		p, err := planFile(t.Context(), ws, root, nil, "promote_artifact", []byte(raw))
		if p != nil || err == nil {
			t.Fatal("model arguments cannot substitute for a verified runtime capture")
		}
	}
}

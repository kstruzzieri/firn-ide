package ai

import (
	"bytes"
	"encoding/json"
	"slices"

	"github.com/kstruzzieri/go-llm/fingerprint"
)

// These flat actions identify a single destination and model. Reject
// duplicate and case-folded keys rather than accepting a last-wins selector.
func decodeModelAction(data []byte, dst any, fields ...string) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	if token, err := dec.Token(); err != nil || token != json.Delim('{') {
		return errApplyInvalidField
	}
	for dec.More() {
		key, err := dec.Token()
		name, ok := key.(string)
		i := slices.Index(fields, name)
		if err != nil || !ok || i < 0 {
			return errApplyInvalidField
		}
		fields = slices.Delete(fields, i, i+1)
		var value json.RawMessage
		if err := dec.Decode(&value); err != nil {
			return errApplyInvalidField
		}
	}
	return strictUnmarshal(data, dst)
}

// ModelChoice describes an exact selector. No role, type or capabilities
// declaration is inferred from its presence in a listing.
type ModelChoice struct {
	Model           string               `json:"model"`
	CapabilityFacts ModelCapabilityFacts `json:"capabilityFacts"`
	Access          *ModelAccess         `json:"access,omitempty"`
}

type NamedModelRequest struct {
	Provider string `json:"provider"`
	Revision string `json:"revision"`
	Model    string `json:"model"`
}

func (req NamedModelRequest) valid() bool {
	return validRequestIdentifier(req.Provider) && validRevision(req.Revision) && listedModelName(req.Model, "")
}

func (req *NamedModelRequest) UnmarshalJSON(data []byte) error {
	type wire NamedModelRequest
	if err := decodeModelAction(data, (*wire)(req), "provider", "revision", "model"); err != nil {
		return err
	}
	if !req.valid() {
		return errApplyInvalidField
	}
	return nil
}

type NamedModelResult struct {
	Status     string              `json:"status"`
	Projection *SettingsProjection `json:"projection,omitempty"`
}

// AddNamedModel changes the shared endpoint's named models only. It cannot
// create an authored role, issue a grant or contact the provider.
func (s *Service) AddNamedModel(req NamedModelRequest) (NamedModelResult, error) {
	if !req.valid() {
		return NamedModelResult{Status: "invalid"}, nil
	}
	s.bindingGate.Lock()
	if s.isClosing() || s.conversationsBusy() {
		s.bindingGate.Unlock()
		return NamedModelResult{Status: "busy"}, nil
	}
	sn := s.snapshotOrBuild()
	t, ok := appliedModelTarget(sn, req.Provider, req.Revision)
	ticket := s.creds.begin()
	s.bindingGate.Unlock()
	if !ok {
		return NamedModelResult{Status: "conflict"}, nil
	}
	keys := s.postApplyKeys(s.storeCtx, sn, nil, ticket)
	s.bindingGate.Lock()
	defer s.bindingGate.Unlock()
	if s.isClosing() || s.conversationsBusy() {
		return NamedModelResult{Status: "busy"}, nil
	}
	if sn != s.snapshotOrBuild() || !currentModelTarget(sn, t) {
		return NamedModelResult{Status: "conflict"}, nil
	}
	cfg, ok := s.modelConfig(sn, t, keys)
	if !ok {
		return NamedModelResult{Status: "unavailable"}, nil
	}
	if !listedModelName(req.Model, cfg.Providers[req.Provider].APIKey) || cfg.SecretMatcher()(req.Model) {
		return NamedModelResult{Status: "invalid"}, nil
	}
	result := NamedModelResult{Status: "unavailable"}
	s.evidence.read(s.storeCtx, func(r fingerprint.EvidenceReader, _ string) {
		if r == nil {
			return
		}
		if err := s.evidence.store.Log().AddNamedModel(s.storeCtx, t.Destination.Endpoint, req.Model); err != nil {
			result.Status = "save_failed"
			return
		}
		result.Status = "completed"
	})
	if result.Status == "completed" {
		p := s.credentialProjection(sn, keys)
		result.Projection = &p
	}
	return result, nil
}

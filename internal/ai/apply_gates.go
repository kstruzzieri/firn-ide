package ai

import (
	"context"
	"maps"
	"slices"
	"strings"

	"github.com/kstruzzieri/go-llm/config"
	"github.com/kstruzzieri/go-llm/provider"
)

// Design decision 12 (#493): Firn consumes only `agent`, so Apply's gates read
// agent plus the use cases the Apply TOUCHES — a bound use case whose resolved
// model, chain or exposure differs between the document before the staged
// changes and after them. A route the change leaves alone is never checked
// and never asked about, so an edit is never refused for a shortfall it did
// not cause; a touched route that misses its floor is refused, so Firn never
// writes a new one. frontend/src/types/golemConfig.ts predicts the same set
// from the projection (`touchedUseCasesOf`), and the shared fixture under
// testdata/apply_gates pins the two to each other.

// applyGates is what one Apply's gates read. The dry run that derives it
// runs with a dry *applyGates (nil in tests that need no record): every
// mutation runs ungated, and it records which selectors the staged changes
// write.
type applyGates struct {
	// dry marks the deriving run; wrote is its record of every selector an
	// override or an asserted capability list wrote.
	dry   bool
	wrote map[modelSelector]bool

	// scope holds the use cases whose Firn floors are checked: agent plus the
	// touched set. nil checks every default — a whole-document source (blank
	// or profile) replaces the file, so every route in it is the Apply's.
	scope map[string]bool
	// confirm is the exact unknown-use-case acknowledgement each selector
	// group must carry: the floorless touched use cases its changes touch.
	confirm map[modelSelector][]string
	// confirmed is every use case some group acknowledges.
	confirmed map[string]bool
	// touched is the touched set itself.
	touched map[string]bool
	// narrowed is the part of it the Apply can narrow (#350): the only
	// floorless use cases asked about.
	narrowed map[string]bool
	// changed holds the roles whose state the Apply changes (or creates): on
	// a touched use case's chain, each is a new answer to its floor.
	changed map[string]bool
	// explain reads the capability evidence every floor is judged by (#459);
	// nil judges from the config, catalog and type alone.
	explain evidenceExplainer
	// keepsList is the dry run's decision, per removed role, whether its
	// redundant list must stay (sameSurvivorVerdicts). The gated run decides
	// again and refuses with a conflict when the two differ, so an answer
	// golem saves between the two store reads never shapes a document the
	// gates did not derive.
	keepsList map[string]bool
	// survivors is the verdict each floor a survivor serves had, on the
	// selector whose redundant list the gated run dropped (expectSurvivor).
	survivors map[modelSelector]map[string]provider.CapVerdict
}

// keepListDecision says whether removed role's redundant list stays, as
// decide reads the evidence now. The dry run records its decision; the gated
// run decides again and reports drifted when an answer golem saved between
// the two runs changed it, since the gated run's scope was derived from the
// dry run's document. Nil gates decide alone.
func (g *applyGates) keepListDecision(role string, decide func() bool) (keep, drifted bool) {
	keep = decide()
	if g == nil {
		return keep, false
	}
	if dryKeep, decided := g.keepsList[role]; decided && !g.dry {
		return keep, dryKeep != keep
	}
	if g.keepsList != nil {
		g.keepsList[role] = keep
	}
	return keep, false
}

// expectSurvivor records, for the gated run, the verdict the survivor
// selector gives useCase's floor when a redundant list is dropped from it:
// the finished document must give the same (survivorDrift), whatever the
// Apply's scope. The dry run has nothing to record.
func (g *applyGates) expectSurvivor(sel modelSelector, useCase string, verdict provider.CapVerdict) {
	if g == nil || g.dry {
		return
	}
	if g.survivors == nil {
		g.survivors = map[modelSelector]map[string]provider.CapVerdict{}
	}
	if g.survivors[sel] == nil {
		g.survivors[sel] = map[string]provider.CapVerdict{}
	}
	g.survivors[sel][useCase] = verdict
}

// survivorDrift reports whether ev gives any recorded survivor floor another
// verdict than the one recorded when its list was dropped.
func (g *applyGates) survivorDrift(ev capabilityEvidence) bool {
	if g == nil {
		return false
	}
	for sel, floors := range g.survivors {
		for useCase, want := range floors {
			if ev.verdict(sel, firnUseCaseFloors[useCase]) != want {
				return true
			}
		}
	}
	return false
}

// evidence is the capability evidence for cfg, every model.
func (g *applyGates) evidence(cfg *config.Config) capabilityEvidence {
	var e evidenceExplainer
	if g != nil {
		e = g.explain
	}
	return e.explain(cfg, nil, forGate)
}

// selectorMasks is the counted evidence for sel as it will stand once a role
// of modelType holding no list is routed there in cfg (withSelector; role is
// the role a retarget moves, else ""). Upstream's eligibility gate and Firn's
// own read these, never the request's capability facts (#459).
func (g *applyGates) selectorMasks(cfg *config.Config, sel modelSelector, modelType, role string) (yes, known provider.Capability) {
	var e evidenceExplainer
	if g != nil {
		e = g.explain
	}
	return e.explain(withSelector(cfg, sel, modelType, role), &sel, forGate).masks(sel)
}

func (g *applyGates) changedSet() map[string]bool {
	if g == nil {
		return nil
	}
	return g.changed
}

// isDry reports whether gates belong to the deriving run, which checks nothing.
func (g *applyGates) isDry() bool { return g == nil || g.dry }

// recordWrite notes, in the deriving run, that a staged change wrote selector.
func (g *applyGates) recordWrite(selector modelSelector) {
	if g != nil && g.wrote != nil {
		g.wrote[selector] = true
	}
}

func (g *applyGates) inScope(useCase string) bool {
	return g == nil || g.scope == nil || g.scope[useCase]
}

// floors is the requirement table handed to go-llm's eligibility gate: only
// the in-scope floors. go-llm evaluates every other affected use case as
// unknown/no_requirements, which Firn's own gate (refuseIneligible) has
// already settled by the time the call runs. The dry run hands none.
func (g *applyGates) floors() map[string]provider.Capability {
	out := map[string]provider.Capability{}
	if g.isDry() {
		return out
	}
	for useCase, floor := range firnUseCaseFloors {
		if g.inScope(useCase) {
			out[useCase] = floor
		}
	}
	return out
}

// deriveApplyGates runs the staged changes ungated on a scratch copy of the
// source document and compares every default before and after. Gates only
// refuse, with one exception both runs decide from the evidence: whether a
// removed role's redundant list stays (keepsList), where the gated run
// refuses if its decision differs. So the gated run that follows writes the
// same document the scratch one did, or refuses.
func deriveApplyGates(ctx context.Context, req SettingsApplyRequest, active, doc *config.Document, consumed map[string]bool, store storeDecision, explain evidenceExplainer) (*applyGates, *SettingsApplyResult) {
	scratch, result := scratchSourceDocument(ctx, req, active)
	if result != nil {
		return nil, result
	}
	// The dry run reads the same evidence the gated run will: a decision a
	// mutation takes from it (sameSurvivorVerdicts) is then the same in both.
	dry := &applyGates{dry: true, wrote: map[modelSelector]bool{}, explain: explain, keepsList: map[string]bool{}}
	if result := applyStagedChanges(scratch, req, consumed, dry, store, nil); result != nil {
		return nil, result
	}
	before, after := doc.Config(), scratch.Config()
	touched := touchedUseCases(before, after)
	plans, result := planRouteChanges(before, req.Changes, consumed, nil)
	if result != nil {
		return nil, result // unreachable: the dry run planned the same request
	}
	narrowed := narrowedUseCases(before, after, touched)
	gates := &applyGates{
		confirm:   confirmationSets(before, after, plans, narrowed, dry.wrote),
		confirmed: map[string]bool{},
		touched:   touched,
		narrowed:  narrowed,
		changed:   changedRoles(before, after),
		explain:   explain,
		keepsList: dry.keepsList,
	}
	for _, useCases := range gates.confirm {
		for _, useCase := range useCases {
			gates.confirmed[useCase] = true
		}
	}
	if req.Source.Kind == applySourceApplied {
		gates.scope = map[string]bool{useCaseAgent: true}
		maps.Copy(gates.scope, touched)
	}
	return gates, nil
}

// scratchSourceDocument builds a second, disposable copy of the source
// document. The applied source is reloaded and must be the same revision —
// a target that moved in between is the conflict loadApplyTarget would report
// a moment later; blank and profile sources are rebuilt from the request.
func scratchSourceDocument(ctx context.Context, req SettingsApplyRequest, active *config.Document) (*config.Document, *SettingsApplyResult) {
	if req.Source.Kind != applySourceApplied {
		scratch, _, result := applySourceDocument(ctx, req, nil)
		return scratch, result
	}
	scratch, _, err := loadAgentConfigDocument()
	if err != nil || active == nil || scratch.Revision() != active.Revision() {
		return nil, conflictTarget(nil)
	}
	return scratch, nil
}

// roleState is what one role on a chain gives the use cases reaching it:
// its model facts, the exposure the projection shows (a selector's explicit
// list, else the role's own resolved set) and its Think mode.
type roleState struct {
	provider, model, modelType, parameters string
	contextWindow, dimensions              int
	exposed, think                         string
}

func roleStateOf(m config.ModelConfig, overrides map[modelSelector][]string) roleState {
	exposed, ok := overrides[modelSelector{provider: m.Provider, model: m.Name}]
	if !ok {
		exposed = canonicalizeCapabilities(m.ResolvedCapabilities())
	}
	return roleState{
		provider: m.Provider, model: m.Name, modelType: m.Type, parameters: m.Parameters,
		contextWindow: m.ContextWindow, dimensions: m.Dimensions,
		exposed: strings.Join(exposed, ","), think: m.ThinkMode,
	}
}

// chainStates walks a use case's chain as roleUsage does — its role, then
// fallbacks depth first, each role once — and records each role's state.
func chainStates(cfg *config.Config, overrides map[modelSelector][]string, useCase string) []roleState {
	role, ok := cfg.Defaults[useCase]
	if !ok {
		return nil
	}
	var out []roleState
	seen := map[string]bool{}
	var walk func(string)
	walk = func(role string) {
		if seen[role] {
			return
		}
		seen[role] = true
		m, ok := cfg.Models[role]
		if !ok {
			return
		}
		out = append(out, roleStateOf(m, overrides))
		for _, fallback := range m.Fallbacks {
			walk(fallback)
		}
	}
	walk(role)
	return out
}

// changedRoles is every role after the Apply whose state differs from
// before it, a role the Apply creates included.
func changedRoles(before, after *config.Config) map[string]bool {
	beforeOverrides, afterOverrides := selectorCapabilityOverrides(before), selectorCapabilityOverrides(after)
	changed := map[string]bool{}
	for role, m := range after.Models {
		was, ok := before.Models[role]
		if !ok || roleStateOf(was, beforeOverrides) != roleStateOf(m, afterOverrides) {
			changed[role] = true
		}
	}
	return changed
}

// changedChainVerdict is floor's verdict over every role on useCase's chain
// that the Apply changed, by the evidence ev for cfg (#459): ineligible when
// any is a counted no, unknown when any answer is missing — the shortfall a
// change can write into a chain it does not route through its primary (a role
// left behind when the selector's only list moves away, say). Roles it did not
// change are not this Apply's to judge.
func changedChainVerdict(cfg *config.Config, useCase string, floor provider.Capability, changed map[string]bool, ev capabilityEvidence) provider.CapVerdict {
	verdict := provider.CapEligible
	seen := map[string]bool{}
	var walk func(string)
	walk = func(role string) {
		if seen[role] {
			return
		}
		seen[role] = true
		m, ok := cfg.Models[role]
		if !ok {
			return
		}
		if changed[role] {
			verdict = worseVerdict(verdict, ev.verdict(modelSelector{provider: m.Provider, model: m.Name}, floor))
		}
		for _, fallback := range m.Fallbacks {
			walk(fallback)
		}
	}
	walk(cfg.Defaults[useCase])
	return verdict
}

// worseVerdict orders ineligible over unknown over eligible.
func worseVerdict(a, b provider.CapVerdict) provider.CapVerdict {
	rank := func(v provider.CapVerdict) int {
		switch v {
		case provider.CapIneligible:
			return 2
		case provider.CapEligible:
			return 0
		}
		return 1
	}
	if rank(b) > rank(a) {
		return b
	}
	return a
}

// touchedUseCases is the touched set: every use case bound after the Apply
// whose chain states differ from before it. A use case the Apply unbinds has
// no route left to check or ask about.
func touchedUseCases(before, after *config.Config) map[string]bool {
	beforeOverrides, afterOverrides := selectorCapabilityOverrides(before), selectorCapabilityOverrides(after)
	touched := map[string]bool{}
	for useCase := range after.Defaults {
		if !slices.Equal(chainStates(before, beforeOverrides, useCase), chainStates(after, afterOverrides, useCase)) {
			touched[useCase] = true
		}
	}
	return touched
}

// confirmationSets attributes each floorless use case in asked — the touched
// use cases the Apply narrows (#350) — to the selector group whose change
// narrows it, so the editor staging that change is the one that asks. A use
// case whose own staged route moves it belongs to its own group. Any other
// keeps its chain and is narrowed by a role on it that loses a capability or
// its Think: that role's selector group when it WRITES the selector (an
// override or an asserted list, as wrote records them), else every retarget
// that left the selector taking its only list, else the selector's group. A
// group that changes nothing on a selector never attracts a narrowing a later
// group causes there. The set is per selector because the
// acknowledgement is selector-scoped (§3.3): every staged route onto one
// model carries the same value.
func confirmationSets(before, after *config.Config, plans []routePlan, asked map[string]bool, wrote map[modelSelector]bool) map[modelSelector][]string {
	sets := map[modelSelector]map[string]bool{}
	moved := map[string]modelSelector{}
	sources := map[modelSelector][]modelSelector{}
	for _, plan := range plans {
		if sets[plan.selector] == nil {
			sets[plan.selector] = map[string]bool{}
		}
		if plan.action != routeOverride {
			moved[plan.change.UseCase] = plan.selector
		}
		if plan.action == routeRetarget {
			m := before.Models[plan.role]
			source := modelSelector{provider: m.Provider, model: m.Name}
			sources[source] = append(sources[source], plan.selector)
		}
	}
	routed, _ := roleUsage(before)
	beforeOverrides, afterOverrides := selectorCapabilityOverrides(before), selectorCapabilityOverrides(after)
	for useCase := range asked {
		if _, floored := firnUseCaseFloors[useCase]; floored {
			continue
		}
		if group, ok := moved[useCase]; ok {
			sets[group][useCase] = true
			continue
		}
		for role, users := range routed {
			was, ok := before.Models[role]
			now, still := after.Models[role]
			if !ok || !still || !slices.Contains(users, useCase) ||
				!narrows([]roleState{roleStateOf(was, beforeOverrides)}, []roleState{roleStateOf(now, afterOverrides)}) {
				continue
			}
			selector := modelSelector{provider: was.Provider, model: was.Name}
			switch {
			case sets[selector] != nil && wrote[selector]:
				sets[selector][useCase] = true
			case len(sources[selector]) > 0:
				for _, group := range sources[selector] {
					sets[group][useCase] = true
				}
			case sets[selector] != nil:
				sets[selector][useCase] = true
			}
		}
	}
	out := make(map[modelSelector][]string, len(sets))
	for selector, set := range sets {
		out[selector] = slices.Sorted(maps.Keys(set))
	}
	return out
}

// narrowedUseCases is the part of the touched set a change can NARROW (#350):
// a route moved to another model (or newly bound), a capability a role on its
// chain stops exposing, or a Think mode cleared. Only a floorless use case
// the change narrows is asked about; adding a capability or setting Think
// asks nothing.
func narrowedUseCases(before, after *config.Config, touched map[string]bool) map[string]bool {
	beforeOverrides, afterOverrides := selectorCapabilityOverrides(before), selectorCapabilityOverrides(after)
	narrowed := map[string]bool{}
	for useCase := range touched {
		if narrows(chainStates(before, beforeOverrides, useCase), chainStates(after, afterOverrides, useCase)) {
			narrowed[useCase] = true
		}
	}
	return narrowed
}

// narrows compares two chains position by position: a different model at any
// place (or a different length) moves the route; otherwise a capability the
// earlier role exposed and the later one does not, or a Think mode cleared.
func narrows(was, now []roleState) bool {
	if len(was) != len(now) {
		return true
	}
	for i, before := range was {
		after := now[i]
		if before.provider != after.provider || before.model != after.model ||
			before.modelType != after.modelType || before.parameters != after.parameters ||
			before.contextWindow != after.contextWindow || before.dimensions != after.dimensions {
			return true
		}
		if before.think != "" && after.think == "" {
			return true
		}
		kept := strings.Split(after.exposed, ",")
		for _, capability := range strings.Split(before.exposed, ",") {
			if capability != "" && !slices.Contains(kept, capability) {
				return true
			}
		}
	}
	return false
}

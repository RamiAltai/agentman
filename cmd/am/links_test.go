package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
)

// linkBoard seeds projects one and two in category work, home in personal and
// the confidential project vault in work, with one task each, named after the
// project. It returns their ids by project.
func linkBoard(t *testing.T) (func(method, path, body, scope string) (int, string), *Store, map[string]int64) {
	t.Helper()
	ts, st := newTestServerWithStore(t)
	mustCreateCategory(t, ts, "work")
	mustCreateCategory(t, ts, "personal")
	ids := map[string]int64{}
	for _, p := range [][2]string{{"one", "work"}, {"two", "work"}, {"home", "personal"}, {"vault", "work"}} {
		mustCreateProjectIn(t, ts, p[0], p[1])
		tk, _, err := st.CreateTask(CreateTaskInput{Project: p[0], Title: "secret of " + p[0], Priority: 2})
		if err != nil {
			t.Fatal(err)
		}
		ids[p[0]] = tk.ID
	}
	if _, _, err := st.PatchProject("vault", map[string]any{"vault_path": "Work/confidential/x"}, "x"); err != nil {
		t.Fatal(err)
	}
	return func(method, path, body, scope string) (int, string) {
		t.Helper()
		h := map[string]string{"Content-Type": "application/json"}
		if scope != "" {
			h["X-Agent-Scope"] = scope
		}
		r := do(t, ts, method, path, body, h)
		defer r.Body.Close()
		b, _ := io.ReadAll(r.Body)
		return r.StatusCode, string(b)
	}, st, ids
}

func TestCrossProjectLinkGatesAndClears(t *testing.T) {
	_, st, id := linkBoard(t)
	ev, err := st.AddDep(id["one"], id["two"], "x")
	if err != nil || ev == nil || ev.ProjectID != mustGet(t, st, id["one"]).ProjectID {
		t.Fatalf("AddDep = %+v, %v; want an event on the dependent's project", ev, err)
	}
	if _, err := st.AddDep(id["two"], id["one"], "x"); !errors.Is(err, ErrValidation) {
		t.Fatalf("a cycle across projects = %v, want ErrValidation", err)
	}
	ready := func() bool {
		l, err := st.ListTasks(TaskFilter{Project: "one", Ready: true})
		if err != nil {
			t.Fatal(err)
		}
		return len(l) == 1
	}
	var be *BlockedError
	if _, _, err := st.ClaimTask(id["one"], "a"); !errors.As(err, &be) || ready() {
		t.Fatalf("claim with an open prerequisite elsewhere = %v", err)
	}
	// Archiving the other project hides it; it does not finish its work.
	if _, _, err := st.ArchiveProject("two", "x"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.ClaimTask(id["one"], "a"); !errors.As(err, &be) || ready() {
		t.Fatalf("claim with the prerequisite's project archived = %v", err)
	}
	if _, _, err := st.PatchTask(id["two"], map[string]any{"status": "done"}, "x"); err != nil {
		t.Fatal(err)
	}
	if !ready() {
		t.Fatal("not ready after the prerequisite closed")
	}
	if _, _, err := st.ClaimTask(id["one"], "a"); err != nil {
		t.Fatal(err)
	}
}

func TestCrossProjectLinkScopes(t *testing.T) {
	call, _, id := linkBoard(t)
	link := func(from, to, scope string) int {
		code, _ := call("POST", fmt.Sprintf("/api/tasks/%d/deps", id[from]), fmt.Sprintf(`{"depends_on":%d}`, id[to]), scope)
		return code
	}
	for _, c := range []struct {
		from, to, scope string
		want            int
	}{
		{"one", "two", "work/one", http.StatusForbidden}, // cannot read the prerequisite
		{"two", "one", "work/one", http.StatusForbidden}, // cannot change the dependent
		{"one", "home", "work", http.StatusForbidden},
		{"one", "two", "work", http.StatusOK},
		{"one", "home", "", http.StatusOK}, // the human may link any two
	} {
		if got := link(c.from, c.to, c.scope); got != c.want {
			t.Errorf("link %s -> %s as %q = %d, want %d", c.from, c.to, c.scope, got, c.want)
		}
	}
	// Each reader sees the links in its scope in full, the others as id + status.
	for scope, seen := range map[string][]string{"": {"two", "home"}, "work": {"two"}, "work/one": nil} {
		_, body := call("GET", fmt.Sprintf("/api/tasks/%d", id["one"]), "", scope)
		var tk Task
		if err := json.Unmarshal([]byte(body), &tk); err != nil || len(tk.DependsOn) != 2 {
			t.Fatalf("as %q: %v %s", scope, err, body)
		}
		for _, p := range []string{"two", "home"} {
			want := strings.Contains(","+strings.Join(seen, ",")+",", ","+p+",")
			if strings.Contains(body, "secret of "+p) != want || strings.Contains(body, `"project":"`+p+`"`) != want {
				t.Errorf("as %q the link to %s is shown in full = %v, want %v:\n%s", scope, p, !want, want, body)
			}
		}
		for _, d := range tk.DependsOn {
			if d.ID == 0 || d.Status != "todo" {
				t.Errorf("as %q a link lost its id or status: %+v", scope, d)
			}
		}
	}
	// And the other end.
	if _, body := call("GET", fmt.Sprintf("/api/tasks/%d", id["home"]), "", "personal"); strings.Contains(body, "secret of one") {
		t.Errorf("the prerequisite shows its dependent's title out of scope: %s", body)
	}
}

func TestConfidentialProjectsStayUnlinked(t *testing.T) {
	_, st, id := linkBoard(t)
	call, _, n := linkBoard(t)
	if code, body := call("POST", fmt.Sprintf("/api/tasks/%d/deps", n["one"]), fmt.Sprintf(`{"depends_on":%d}`, n["vault"]), ""); code != http.StatusBadRequest || !strings.Contains(body, "confidential_link") {
		t.Errorf("refused link = %d %s, want 400 confidential_link", code, body)
	}
	for _, p := range [][2]string{{"one", "vault"}, {"vault", "one"}} {
		if _, err := st.AddDep(id[p[0]], id[p[1]], "x"); !errors.Is(err, ErrConfidentialLink) {
			t.Errorf("link %s -> %s = %v, want ErrConfidentialLink", p[0], p[1], err)
		}
	}
	// Inside the project links work, and then neither end may move out.
	in, _, err := st.CreateTask(CreateTaskInput{Project: "vault", Title: "inner", Priority: 2})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.AddDep(id["vault"], in.ID, "x"); err != nil {
		t.Fatal(err)
	}
	for _, tk := range []int64{id["vault"], in.ID} {
		if _, _, err := st.MoveTask(tk, "two", "x"); !errors.Is(err, ErrConfidentialLink) {
			t.Errorf("moving linked task %d out of a confidential project = %v, want ErrConfidentialLink", tk, err)
		}
	}
	// Nor may a task linked elsewhere move in.
	if _, err := st.AddDep(id["one"], id["two"], "x"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.MoveTask(id["one"], "vault", "x"); !errors.Is(err, ErrConfidentialLink) {
		t.Errorf("moving a linked task into a confidential project = %v, want ErrConfidentialLink", err)
	}
	// Nor may a project with links elsewhere become confidential.
	for _, p := range []string{"one", "two"} {
		if _, _, err := st.PatchProject(p, map[string]any{"vault_path": "Work/Confidential/y"}, "x"); !errors.Is(err, ErrConfidentialLink) {
			t.Errorf("marking linked project %s confidential = %v, want ErrConfidentialLink", p, err)
		}
	}
}

func TestDepLabel(t *testing.T) {
	for want, d := range map[string]DepRef{"sca-12 (#1190)": {ID: 1190, Ref: 12, Project: "sca"}, "#7": {ID: 7, Status: "todo"}} {
		if got := depLabel(d); got != want {
			t.Errorf("depLabel = %q, want %q", got, want)
		}
	}
}

// The feed's cursor is the log's end even when the feed is filtered: the
// dashboard follows the unfiltered stream from it.
func TestFilteredFeedCursorIsLogEnd(t *testing.T) {
	_, st, _ := linkBoard(t)
	end, err := st.MaxEventID()
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range [][2]string{{"one", ""}, {"", "personal"}, {"", ""}} {
		evs, last, err := st.RecentEvents(f[0], f[1], 5)
		if err != nil || last != end || len(evs) == 0 {
			t.Errorf("RecentEvents(%q, %q) = %d events, cursor %d, %v; want cursor %d", f[0], f[1], len(evs), last, err, end)
		}
	}
}

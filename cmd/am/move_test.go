package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"
)

// moveBoard seeds category work with projects old and new, and a third one in
// another category. It returns a task in old that carries one of everything.
func moveBoard(t *testing.T) (*httptest.Server, *Store, int64) {
	t.Helper()
	ts, st := newTestServerWithStore(t)
	mustCreateCategory(t, ts, "work")
	mustCreateCategory(t, ts, "personal")
	mustCreateProjectIn(t, ts, "old", "work")
	mustCreateProjectIn(t, ts, "new", "work")
	mustCreateProjectIn(t, ts, "away", "personal")
	mk := func(project, title string) int64 {
		tk, _, err := st.CreateTask(CreateTaskInput{Project: project, Title: title, Body: "body", Priority: 1,
			Actor: "maker", Meta: map[string]string{"k": "v"}})
		if err != nil {
			t.Fatal(err)
		}
		return tk.ID
	}
	must := func(_ *Event, err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	mk("new", "already here") // the moved task cannot keep ref 1 or 2
	pre, id, post := mk("old", "old: prereq secret"), mk("old", "old: the task"), mk("old", "old: dependent secret")
	must(st.AddDep(id, pre, "maker"))
	must(st.AddDep(post, id, "maker"))
	must(st.AddLabel(id, "red", "maker"))
	if _, _, err := st.AddComment(id, "maker", "a comment"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.PatchTask(id, map[string]any{"status": "blocked", "assignee": "bob"}, "maker"); err != nil {
		t.Fatal(err)
	}
	backdateTask(t, st, id)
	return ts, st, id
}

func TestMoveTaskKeepsEverythingElse(t *testing.T) {
	_, st, id := moveBoard(t)
	before, err := st.GetTask(id)
	if err != nil {
		t.Fatal(err)
	}
	moved, evs, err := st.MoveTask(id, "new", "mover")
	if err != nil {
		t.Fatal(err)
	}
	if moved.Project != "new" || moved.Ref != 2 || moved.Title != "the task" {
		t.Fatalf("moved = %s-%d %q, want new-2 %q", moved.Project, moved.Ref, moved.Title, "the task")
	}
	if len(evs) != 2 || evs[0].Kind != "task.moved_out" || evs[0].ProjectID != before.ProjectID ||
		evs[1].Kind != "task.moved_in" || evs[1].ProjectID != moved.ProjectID {
		t.Fatalf("events = %+v, want moved_out on old and moved_in on new", evs)
	}
	if d := string(evs[0].Data); !strings.Contains(d, `"ref":[2,2]`) || !strings.Contains(d, `"from":"old"`) {
		t.Fatalf("event data = %s, want the old and new ref and the slugs", d)
	}
	after, err := st.GetTask(id)
	if err != nil {
		t.Fatal(err)
	}
	// Undo the only intended differences; everything else must be identical.
	if len(after.Events) != len(before.Events)+2 {
		t.Fatalf("history has %d events, want %d", len(after.Events), len(before.Events)+2)
	}
	after.ProjectID, after.Project, after.Ref, after.Title = before.ProjectID, before.Project, before.Ref, before.Title
	after.Events = before.Events
	if !reflect.DeepEqual(before, after) {
		b, _ := json.Marshal(before)
		a, _ := json.Marshal(after)
		t.Fatalf("move changed more than the project, ref and title:\n before %s\n after  %s", b, a)
	}
	if len(after.DependsOn) != 1 || len(after.Blocks) != 1 || len(after.Comments) != 1 ||
		len(after.Labels) != 1 || len(after.Meta) != 1 || after.Assignee != "bob" {
		t.Fatalf("fixture is too thin to prove anything: %+v", after)
	}
}

// An open prerequisite left on the old project still gates the moved task.
func TestMoveTaskCrossProjectPrereqStillBlocks(t *testing.T) {
	_, st, id := moveBoard(t)
	if _, _, err := st.MoveTask(id, "new", "mover"); err != nil {
		t.Fatal(err)
	}
	var be *BlockedError
	if _, _, err := st.PatchTask(id, map[string]any{"status": "done"}, "x"); !errors.As(err, &be) {
		t.Fatalf("done with an open prereq = %v, want BlockedError", err)
	}
	pre := be.OpenPrereqs[0]
	if _, _, err := st.PatchTask(pre, map[string]any{"status": "done"}, "x"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.PatchTask(id, map[string]any{"status": "done"}, "x"); err != nil {
		t.Fatalf("done after the prereq closed = %v", err)
	}
	if _, err := st.ProjectGraph("new"); err != nil {
		t.Fatalf("graph with a cross-project edge: %v", err)
	}
}

func TestMoveTaskRefusals(t *testing.T) {
	_, st, id := moveBoard(t)
	if _, _, err := st.ArchiveProject("new", "x"); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		to   string
		want error
	}{{"new", ErrProjectArchived}, {"away", ErrValidation}, {"nope", ErrNotFound}} {
		if _, evs, err := st.MoveTask(id, c.to, "x"); !errors.Is(err, c.want) || evs != nil {
			t.Errorf("move to %s = %v (events %v), want %v", c.to, err, evs, c.want)
		}
	}
	if _, _, err := st.MoveTask(999999, "old", "x"); !errors.Is(err, ErrNotFound) {
		t.Errorf("move of a missing task = %v, want ErrNotFound", err)
	}
	// Already there: success without an event, and the title prefix stays.
	tk, evs, err := st.MoveTask(id, "old", "x")
	if err != nil || len(evs) != 0 || tk.Title != "old: the task" || tk.Ref != 2 {
		t.Errorf("no-op move = %+v, %v, %v", tk, evs, err)
	}
}

func TestMoveTaskTitlePrefix(t *testing.T) {
	_, st, _ := moveBoard(t)
	for in, want := range map[string]string{
		"old: a: b": "a: b", "old: ": "old: ", "older: x": "older: x", "x old: y": "x old: y",
		"old:v2 tag": "old:v2 tag", "old::ns": "old::ns",
	} {
		tk, _, err := st.CreateTask(CreateTaskInput{Project: "old", Title: in, Priority: 2})
		if err != nil {
			t.Fatal(err)
		}
		if got, _, err := st.MoveTask(tk.ID, "new", "x"); err != nil || got.Title != want {
			t.Errorf("title %q became %q (%v), want %q", in, got.Title, err, want)
		}
	}
}

func TestMoveScopes(t *testing.T) {
	ts, st, id := moveBoard(t)
	path := fmt.Sprintf("/api/tasks/%d", id)
	status := func(method, p, body, scope string) int {
		t.Helper()
		r := do(t, ts, method, p, body, map[string]string{"Content-Type": "application/json", "X-Agent-Scope": scope})
		defer r.Body.Close()
		return r.StatusCode
	}
	for _, scope := range []string{"work/old", "work/new", "personal"} {
		if got := status("POST", path+"/move", `{"project":"new"}`, scope); got != http.StatusForbidden {
			t.Errorf("move as %s = %d, want 403", scope, got)
		}
	}
	if got := status("POST", path+"/move", `{}`, "work"); got != http.StatusBadRequest {
		t.Errorf("move without a project = %d, want 400", got)
	}
	if got := status("POST", path+"/move", `{"project":"new"}`, "work"); got != http.StatusOK {
		t.Fatalf("move as work = %d, want 200", got)
	}
	if got := status("GET", path, "", "work/old"); got != http.StatusForbidden {
		t.Errorf("read from the old project's scope = %d, want 403", got)
	}
	// Linked titles: hidden from a project scope, shown to the category.
	read := func(scope string) string {
		t.Helper()
		r := do(t, ts, "GET", path, "", map[string]string{"X-Agent-Scope": scope})
		defer r.Body.Close()
		b, _ := io.ReadAll(r.Body)
		var tk Task
		if err := json.Unmarshal(b, &tk); err != nil || len(tk.DependsOn) != 1 || len(tk.Blocks) != 1 {
			t.Fatalf("read as %s: %v %s", scope, err, b)
		}
		return tk.DependsOn[0].Title + "|" + tk.Blocks[0].Title
	}
	if got := read("work/new"); strings.Contains(got, "secret") {
		t.Errorf("a project scope sees linked titles: %q", got)
	}
	if got := read("work"); strings.Count(got, "secret") != 2 {
		t.Errorf("the category scope lost linked titles: %q", got)
	}
	_ = st
}

// moveOnRead moves the task the first time the handler reads the request body,
// i.e. after the handler's first scope check and before its mutation.
type moveOnRead struct {
	io.Reader
	move func()
}

func (m *moveOnRead) Read(p []byte) (int, error) {
	if m.move != nil {
		m.move()
		m.move = nil
	}
	return m.Reader.Read(p)
}

func TestMoveDuringRequestIsRefused(t *testing.T) {
	for _, c := range []struct{ method, suffix, body string }{
		{"PATCH", "", `{"title":"hijacked"}`},
		{"POST", "/claim", `{}`},
		{"POST", "/comments", `{"body":"hijacked"}`},
		{"POST", "/labels", `{"label":"hijacked"}`},
		{"POST", "/deps", `{"depends_on":1}`},
		{"POST", "/move", `{"project":"old"}`},
	} {
		_, st, id := moveBoard(t)
		req := httptest.NewRequest(c.method, fmt.Sprintf("http://127.0.0.1/api/tasks/%d%s", id, c.suffix), nil)
		req.Body = io.NopCloser(&moveOnRead{strings.NewReader(c.body), func() {
			if _, _, err := st.MoveTask(id, "new", "mover"); err != nil {
				t.Fatal(err)
			}
		}})
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Agent-Scope", "work/old")
		rec := httptest.NewRecorder()
		NewServer(st).Handler().ServeHTTP(rec, req)
		if tk, _ := st.GetTask(id); tk.Project != "new" {
			t.Fatalf("%s %s: the hook did not run, so nothing was tested", c.method, c.suffix)
		}
		if rec.Code != http.StatusForbidden {
			t.Errorf("%s %s after a mid-request move = %d %s, want 403", c.method, c.suffix, rec.Code, rec.Body)
		}
	}
}

func TestCmdMove(t *testing.T) {
	t.Setenv("AGENTMAN_PROJECT", "web") // must not become the target
	stub, calls := recordingStub(t, `{}`)
	c := newTestClient(stub.URL, stub.Client())
	captureStderr(t, func() {
		for _, argv := range [][]string{{"4"}, {"-p", "new"}} {
			if code := captureExit(t, func() { cmdMove(c, parse(argv)) }); code != 5 {
				t.Errorf("am move %v exit = %d, want 5", argv, code)
			}
		}
	})
	if code := captureExit(t, func() { cmdMove(c, parse([]string{"4", "web-5", "-p", "new"})) }); code != -1 {
		t.Fatalf("exit = %d", code)
	}
	want := []recordedCall{{"POST", "/api/tasks/4/move", `{"project":"new"}`}, {"POST", "/api/tasks/web-5/move", `{"project":"new"}`}}
	got := *calls
	for i := range got {
		got[i].body = strings.TrimSpace(got[i].body)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("calls = %+v, want %+v", got, want)
	}
}

// A prerequisite closing in another project wakes `am wait --ready -p`, and a
// `--done` wait by slug-ref survives the task moving. Both must come from the
// live stream, so the periodic re-check is pushed out of reach.
func TestWaitAcrossProjects(t *testing.T) {
	ts, st, id := moveBoard(t)
	orig := waitRecheckEvery
	waitRecheckEvery = time.Minute
	t.Cleanup(func() { waitRecheckEvery = orig })
	isolateIdentity(t)
	for _, tk := range mustList(t, st, "new") { // nothing else may be ready in new
		if _, _, err := st.PatchTask(tk.ID, map[string]any{"status": "done"}, "x"); err != nil {
			t.Fatal(err)
		}
	}
	if _, _, err := st.PatchTask(id, map[string]any{"status": "todo", "assignee": ""}, "x"); err != nil {
		t.Fatal(err)
	}
	post := func(path, body string) {
		time.Sleep(300 * time.Millisecond) // let the waiter subscribe
		m := "POST"
		if strings.HasPrefix(body, `{"status"`) {
			m = "PATCH"
		}
		r := do(t, ts, m, path, body, map[string]string{"Content-Type": "application/json"})
		r.Body.Close()
		if r.StatusCode != http.StatusOK {
			t.Errorf("%s %s = %d", m, path, r.StatusCode)
		}
	}
	wait := func(argv ...string) (string, int) {
		code := 0
		out := captureStdout(t, func() {
			captureStderr(t, func() {
				code = captureExit(t, func() { cmdWait(newTestClient(ts.URL, ts.Client()), parse(append(argv, "--timeout", "8s"))) })
			})
		})
		return strings.TrimSpace(out), code
	}
	pre := mustGet(t, st, id).DependsOn[0].ID
	if _, _, err := st.MoveTask(id, "new", "x"); err != nil {
		t.Fatal(err)
	}
	go post(fmt.Sprintf("/api/tasks/%d", pre), `{"status":"done"}`)
	if out, code := wait("--ready", "-p", "new"); code != -1 || out != fmt.Sprint(id) {
		t.Fatalf("wait --ready -p new = %q exit %d, want %d", out, code, id)
	}

	dep := mustGet(t, st, id).Blocks[0]
	go func() {
		post(fmt.Sprintf("/api/tasks/%d/move", dep.ID), `{"project":"new"}`)
		post(fmt.Sprintf("/api/tasks/%d", id), `{"status":"done"}`)
		post(fmt.Sprintf("/api/tasks/%d", dep.ID), `{"status":"done"}`)
	}()
	if _, code := wait(fmt.Sprintf("old-%d", dep.Ref), "--done"); code != -1 {
		t.Fatalf("wait --done across a move: exit %d", code)
	}
}

func mustGet(t *testing.T, st *Store, id int64) *Task {
	t.Helper()
	tk, err := st.GetTask(id)
	if err != nil {
		t.Fatal(err)
	}
	return tk
}

func mustList(t *testing.T, st *Store, project string) []Task {
	t.Helper()
	l, err := st.ListTasks(TaskFilter{Project: project})
	if err != nil {
		t.Fatal(err)
	}
	return l
}

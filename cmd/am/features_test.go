package main

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
)

func TestListFeatures(t *testing.T) {
	call, st, id := linkBoard(t)
	mk := func(project, title string, pr int, deps ...int64) int64 {
		tk, _, err := st.CreateTask(CreateTaskInput{Project: project, Title: title, Priority: pr})
		if err != nil {
			t.Fatal(err)
		}
		for _, d := range deps {
			if _, err := st.AddDep(tk.ID, d, "x"); err != nil {
				t.Fatal(err)
			}
		}
		return tk.ID
	}
	// deep <- mid <- big; shared by small, which also needs a task in personal.
	deep, mid := id["two"], id["one"]
	if _, err := st.AddDep(mid, deep, "x"); err != nil {
		t.Fatal(err)
	}
	big := mk("one", "big", 2, mid)
	small := mk("one", "small", 1, deep, id["home"])
	mk("two", "in no feature", 2)
	for _, f := range []int64{big, small} {
		if _, err := st.AddLabel(f, "feature", "x"); err != nil {
			t.Fatal(err)
		}
	}
	list := func(query, scope string) []Feature {
		t.Helper()
		code, body := call("GET", "/api/features"+query, "", scope)
		var fs []Feature
		if err := json.Unmarshal([]byte(body), &fs); code != 200 || err != nil {
			t.Fatalf("features%s as %q = %d %v %s", query, scope, code, err, body)
		}
		return fs
	}
	show := func(fs []Feature) string {
		var b strings.Builder
		for _, f := range fs {
			fmt.Fprintf(&b, "%s:", f.Title)
			ids := []int64{}
			for _, p := range f.Pieces {
				ids = append(ids, p.ID)
			}
			slices.Sort(ids)
			fmt.Fprint(&b, ids, " ")
		}
		return strings.TrimSpace(b.String())
	}
	want := fmt.Sprintf("small:%v big:%v", sorted(deep, id["home"]), sorted(deep, mid))
	if got := show(list("", "")); got != want {
		t.Fatalf("features = %s, want %s", got, want)
	}
	if w := list("", "")[1].WaitsFor; !slices.Equal(w, []int64{mid}) {
		t.Errorf("big waits for %v, want only %d", w, mid)
	}
	// A finished piece stays, and so does what lies behind it.
	for _, d := range []int64{deep, mid} {
		if _, _, err := st.PatchTask(d, map[string]any{"status": "done"}, "x"); err != nil {
			t.Fatal(err)
		}
	}
	if got := show(list("", "")); got != want {
		t.Errorf("after two pieces finished: %s, want %s", got, want)
	}
	// Filters keep a feature that has any task there.
	for q, w := range map[string]string{"?project=two": "small big", "?category=personal": "small", "?project=vault": ""} {
		names := []string{}
		for _, f := range list(q, "") {
			names = append(names, f.Title)
		}
		if strings.Join(names, " ") != w {
			t.Errorf("features%s = %v, want %q", q, names, w)
		}
	}
	// Scopes: the main task must be readable, other pieces shrink to id + status.
	if got := list("", "work/two"); len(got) != 0 {
		t.Errorf("as work/two: %+v, want none", got)
	}
	for scope, hidden := range map[string][]string{"work": {"home"}, "work/one": {"home", "two"}} {
		code, body := call("GET", "/api/features", "", scope)
		if code != 200 || !strings.Contains(body, "small") {
			t.Errorf("as %s: %d %s", scope, code, body)
		}
		for _, p := range hidden {
			if strings.Contains(body, "secret of "+p) || strings.Contains(body, `"project":"`+p+`"`) {
				t.Errorf("as %s a piece in %s is shown: %s", scope, p, body)
			}
		}
	}
	if code, _ := call("GET", "/api/features?category=personal", "", "work"); code != 403 {
		t.Errorf("an explicit category out of scope = %d, want 403", code)
	}
	// A feature on an archived board is hidden; an archived piece is marked.
	if _, _, err := st.ArchiveProject("two", "x"); err != nil {
		t.Fatal(err)
	}
	marked := false
	for _, p := range list("", "")[1].Pieces {
		marked = marked || (p.ID == deep && p.Archived)
	}
	if !marked {
		t.Error("the piece on an archived board is not marked")
	}
	if _, _, err := st.ArchiveProject("one", "x"); err != nil {
		t.Fatal(err)
	}
	if got := list("", ""); len(got) != 0 {
		t.Errorf("features of an archived board: %+v", got)
	}
}

func sorted(ids ...int64) []int64 { slices.Sort(ids); return ids }

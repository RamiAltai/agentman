package main

import (
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
)

// osExit is the process-exit function. Tests replace it with a panic-based
// stub so that fail() can be tested without killing the test binary.
var osExit = os.Exit

// Boolean (valueless) flags; everything else with a leading dash consumes the
// next token as its value. Aliases are canonicalised in canonFlag.
// Registration is global: adding "done" (for `am wait <id> --done`) makes
// --done valueless for EVERY verb — fine today, since no verb takes a done
// value flag.
var boolFlags = map[string]bool{"json": true, "mine": true, "all": true, "comments": true, "yes": true, "log": true, "ready": true, "blocked": true, "done": true}

// Repeatable value flags: every occurrence is collected (in order) into
// Args.multi instead of last-wins Args.flags. A flag is multi OR single,
// never both, and (like boolFlags) registration is global across verbs.
var multiFlags = map[string]bool{"meta": true}

type Args struct {
	pos   []string
	flags map[string]string
	bools map[string]bool
	multi map[string][]string
}

func (a Args) flag(k string) string  { return a.flags[k] }
func (a Args) has(k string) bool     { return a.bools[k] }
func (a Args) all(k string) []string { return a.multi[k] }
func (a Args) at(i int) string {
	if i < len(a.pos) {
		return a.pos[i]
	}
	return ""
}

// parse splits argv into positionals, value flags, and boolean flags in any
// order, so `am new "title" --body x` and `am new --body x "title"` both work.
// A bare `--` ends the flags (everything after it is positional), and a dash
// token whose name has whitespace ("- fixed parser") is text, not a flag. A
// value flag with no value (last token, or followed by another flag) is a
// usage error; pass --flag=VALUE for a value that itself starts with '-'. A
// boolean flag accepts --flag=true/false; any other value is a usage error.
func parse(argv []string) Args {
	a := Args{flags: map[string]string{}, bools: map[string]bool{}, multi: map[string][]string{}}
	value := func(i int, key string) string {
		if i+1 >= len(argv) || isFlagToken(argv[i+1]) {
			usageErr("--%s requires a value (use --%s=VALUE if it starts with '-')", key, key)
		}
		return argv[i+1]
	}
	for i := 0; i < len(argv); i++ {
		s := argv[i]
		if s == "--" {
			a.pos = append(a.pos, argv[i+1:]...)
			break
		}
		if isFlagToken(s) {
			key := canonFlag(strings.TrimLeft(s, "-"))
			if eq := strings.IndexByte(key, '='); eq >= 0 {
				k := canonFlag(key[:eq])
				if boolFlags[k] { // --json=true / --json=false; never a silent no-op
					b, err := strconv.ParseBool(key[eq+1:])
					if err != nil {
						usageErr("--%s takes no value (got %q)", k, key[eq+1:])
					}
					a.bools[k] = b
					continue
				}
				if multiFlags[k] {
					a.multi[k] = append(a.multi[k], key[eq+1:])
					continue
				}
				a.flags[k] = key[eq+1:]
				continue
			}
			if boolFlags[key] {
				a.bools[key] = true
				continue
			}
			if multiFlags[key] {
				a.multi[key] = append(a.multi[key], value(i, key))
				i++
				continue
			}
			a.flags[key] = value(i, key)
			i++
			continue
		}
		a.pos = append(a.pos, s)
	}
	return a
}

// isFlagToken reports whether s is a flag: it starts with '-', is not a bare
// "-" (the unassign token), and its name (before any '=') has no whitespace.
func isFlagToken(s string) bool {
	if len(s) < 2 || s[0] != '-' {
		return false
	}
	name, _, _ := strings.Cut(strings.TrimLeft(s, "-"), "=")
	return !strings.ContainsAny(name, " \t\n")
}

// parseMetaFlags folds repeated --meta key=value tokens into one map for a
// single JSON body (the structural atomicity guarantee: one request, one
// event). Tokens split at the FIRST '=' — values may themselves contain '='.
// allowEmpty permits `--meta k=` (edit's remove-the-key form); create rejects it.
func parseMetaFlags(a Args, allowEmpty bool) map[string]any {
	m := map[string]any{}
	for _, tok := range a.all("meta") {
		eq := strings.IndexByte(tok, '=')
		if eq < 0 {
			fail(5, "--meta requires key=value")
		}
		k, v := tok[:eq], tok[eq+1:]
		if v == "" && !allowEmpty {
			fail(5, "--meta %s= is empty (only `am edit` removes keys this way)", k)
		}
		m[k] = v
	}
	return m
}

// metaKeyArg extracts the single --meta KEY for the filter verbs (ls/next/
// wait), where meta scoping is by key presence only.
func metaKeyArg(a Args, verb string) string {
	m := a.all("meta")
	if len(m) == 0 {
		return ""
	}
	if len(m) > 1 {
		fail(5, "%s: one --meta key only", verb)
	}
	if strings.ContainsRune(m[0], '=') {
		fail(5, "%s --meta takes a key, not key=value", verb)
	}
	return m[0]
}

func canonFlag(k string) string {
	switch k {
	case "p":
		return "project"
	case "s":
		return "status"
	case "c":
		// -c is the category flag everywhere; main.go rewrites -c → --comments
		// for `am show` only, preserving the documented `am show <id> -c`.
		return "category"
	case "a":
		return "assign"
	case "l":
		return "label"
	default:
		return k
	}
}

func me() string { return resolveAgent() }

// projectFor resolves the active project: -p/--project, else AGENTMAN_PROJECT.
func projectFor(a Args) string {
	if p := a.flag("project"); p != "" {
		return p
	}
	return os.Getenv("AGENTMAN_PROJECT")
}

// categoryFor resolves the active category: -c/--category, else AGENTMAN_CATEGORY.
func categoryFor(a Args) string {
	if c := a.flag("category"); c != "" {
		return c
	}
	return os.Getenv("AGENTMAN_CATEGORY")
}

// ---------- verbs ----------

func cmdLs(c *Client, a Args) {
	qs := url.Values{}
	proj := projectFor(a)
	if proj != "" && !a.has("all") {
		qs.Set("project", proj)
	}
	if cat := categoryFor(a); cat != "" && !a.has("all") {
		qs.Set("category", cat)
	}
	switch {
	case a.flag("status") != "":
		qs.Set("status", a.flag("status"))
	case !a.has("all"):
		qs.Set("status", "todo,doing,blocked") // hide done by default
	}
	self := me() // resolved once: it reads the identity file
	if a.has("mine") {
		if self == "" {
			fail(5, "set AGENTMAN_AGENT to use --mine")
		}
		qs.Set("assignee", self)
	}
	if a.has("ready") {
		qs.Set("ready", "true")
	}
	if a.has("blocked") {
		qs.Set("blocked", "true")
	}
	if v := a.flag("stale"); v != "" {
		qs.Set("stale", v) // Go duration, e.g. 30m / 48h; server validates
	}
	if v := a.flag("grep"); v != "" {
		qs.Set("q", v) // substring match on title OR body (ASCII-case-insensitive)
	}
	if v := a.flag("label"); v != "" {
		qs.Set("label", v) // server validates/normalizes
	}
	if k := metaKeyArg(a, "ls"); k != "" {
		qs.Set("meta_key", k) // server validates/normalizes
	}
	limit := 50
	if v := a.flag("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 0 {
			usageErr("ls: --limit must be a non-negative integer (0 = the server max, %d)", maxTaskListLimit)
		}
		limit = n
	}
	// The server caps every list at maxTaskListLimit, so 0 and larger values
	// mean the cap, and the truncation hint must fire there too.
	if limit == 0 || limit > maxTaskListLimit {
		limit = maxTaskListLimit
	}
	qs.Set("limit", strconv.Itoa(limit))

	data := c.doOrFail("GET", "/api/tasks?"+qs.Encode(), nil)
	var tasks []Task
	decodeResp(data, &tasks)
	truncated := len(tasks) >= limit
	hint := fmt.Sprintf("… %d shown; narrow with --status or -p, or raise --limit (max %d)", limit, maxTaskListLimit)
	if a.has("json") {
		printJSON(tasks)
		if truncated { // stderr, so stdout stays one parseable JSON array
			fmt.Fprintln(os.Stderr, hint)
		}
		return
	}
	showProj := proj == "" || a.has("all")
	for _, t := range tasks {
		fmt.Println(taskLine(t, showProj, self))
	}
	if truncated {
		fmt.Println(hint)
	}
}

// depLabel names a linked task: "sca-12 (#1190)", or only "#1190" when it is
// outside the caller's scope.
func depLabel(d DepRef) string {
	if d.Project == "" {
		return fmt.Sprintf("#%d", d.ID)
	}
	return fmt.Sprintf("%s-%d (#%d)", d.Project, d.Ref, d.ID)
}

func cmdShow(c *Client, a Args) {
	id := needID(a, "show")
	data := c.doOrFail("GET", "/api/tasks/"+id, nil)
	var t Task
	decodeResp(data, &t)
	if a.has("json") {
		printJSON(t)
		return
	}
	fmt.Printf("#%d %s  %s  [%s] p%d\n", t.ID, t.Status, assignee(t.Assignee, me()), t.Project, t.Priority)
	fmt.Println(t.Title)
	if strings.TrimSpace(t.Body) != "" {
		fmt.Println(t.Body)
	}
	if len(t.Labels) > 0 {
		fmt.Println("labels: " + strings.Join(t.Labels, " "))
	}
	if len(t.Meta) > 0 {
		keys := make([]string, 0, len(t.Meta))
		for k := range t.Meta {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		parts := make([]string, len(keys))
		for i, k := range keys {
			parts[i] = k + "=" + t.Meta[k]
		}
		fmt.Println("meta: " + strings.Join(parts, " "))
	}
	fmt.Printf("created %s · %d comment%s\n", shortTime(t.CreatedAt), t.NComments, plural(t.NComments))
	if len(t.DependsOn) > 0 {
		parts := make([]string, len(t.DependsOn))
		for i, d := range t.DependsOn {
			parts[i] = depLabel(d) + " " + d.Status
		}
		fmt.Println("depends on: " + strings.Join(parts, " · "))
	}
	if len(t.Blocks) > 0 {
		parts := make([]string, len(t.Blocks))
		for i, d := range t.Blocks {
			parts[i] = depLabel(d)
		}
		fmt.Println("blocks: " + strings.Join(parts, " · "))
	}
	if a.has("comments") {
		for _, cm := range t.Comments {
			fmt.Printf("%s %s  %s\n", cm.Author, shortTime(cm.CreatedAt), cm.Body)
		}
	}
}

func cmdNew(c *Client, a Args) {
	title := a.at(0)
	if strings.TrimSpace(title) == "" {
		usageErr("usage: am new \"title\" [--body ..] [-p project] [--priority N] [--assign A] [--meta k=v]...")
	}
	proj := projectFor(a)
	if proj == "" {
		fail(5, "no project: set AGENTMAN_PROJECT or pass -p <slug>")
	}
	body := map[string]any{"project": proj, "title": title}
	if v := a.flag("body"); v != "" {
		body["body"] = v
	}
	if v := a.flag("priority"); v != "" {
		body["priority"] = priorityArg(v)
	}
	if v := a.flag("assign"); v != "" {
		body["assignee"] = resolveWho(v)
	}
	if m := parseMetaFlags(a, false); len(m) > 0 {
		body["meta"] = m
	}
	data := c.doOrFail("POST", "/api/tasks", body)
	var t Task
	decodeResp(data, &t)
	fmt.Println(t.ID) // print only the id
}

func cmdClaim(c *Client, a Args) {
	id := needID(a, "claim")
	if me() == "" {
		fail(5, "set AGENTMAN_AGENT to claim tasks")
	}
	var body any
	if v := a.flag("steal-stale"); v != "" {
		body = map[string]any{"steal_stale": v} // Go duration, e.g. 30m / 48h
	}
	st, data := c.do("POST", "/api/tasks/"+id+"/claim", body)
	switch {
	case st >= 200 && st < 300:
		var t Task
		decodeResp(data, &t)
		fmt.Println(t.ID)
	case st == 404:
		fail(3, "claim: #%s not found", id)
	case st == 409:
		var e struct {
			Error       string  `json:"error"`
			Assignee    string  `json:"assignee"`
			OpenPrereqs []int64 `json:"open_prereqs"`
		}
		json.Unmarshal(data, &e) // error body: a bad shape falls back to the generic message
		if e.Error == "blocked" {
			// Format the open prereq IDs for a clear error message.
			parts := make([]string, len(e.OpenPrereqs))
			for i, id := range e.OpenPrereqs {
				parts[i] = fmt.Sprintf("#%d", id)
			}
			fail(4, "claim: #%s blocked — prereqs not done (%s)", id, strings.Join(parts, " "))
		}
		if e.Error == "not_stale" {
			fail(4, "claim: #%s held by %s (not stale yet)", id, e.Assignee)
		}
		fail(4, "claim: #%s held by %s", id, e.Assignee)
	case st == 400:
		fail(5, "claim: %s", apiErr(data, "invalid request"))
	case st == 401:
		fail(9, "claim: %s", apiErr(data, "invalid or revoked token"))
	case st == 403:
		fail(8, "claim: #%s out of scope", id)
	default:
		fail(1, "claim: %s", apiErr(data, "error"))
	}
}

// cmdNext atomically picks and claims the highest-priority ready task
// (FIFO within a priority). Prints only the claimed id, like cmdClaim.
func cmdNext(c *Client, a Args) {
	if me() == "" {
		fail(5, "set AGENTMAN_AGENT to pick up tasks")
	}
	scope := map[string]any{}
	if proj := projectFor(a); proj != "" {
		scope["project"] = proj
	}
	if cat := categoryFor(a); cat != "" {
		scope["category"] = cat
	}
	if k := metaKeyArg(a, "next"); k != "" {
		scope["meta_key"] = k
	}
	var body any
	if len(scope) > 0 {
		body = scope
	}
	st, data := c.do("POST", "/api/tasks/next", body)
	switch {
	case st >= 200 && st < 300:
		var t Task
		decodeResp(data, &t)
		if a.has("json") {
			printJSON(t)
			return
		}
		fmt.Println(t.ID)
	case st == 404:
		// Also covers a bad -p/-c slug (the server can't tell them apart).
		fail(3, "next: no ready task")
	case st == 400:
		fail(5, "next: %s", apiErr(data, "invalid request"))
	case st == 403:
		// An explicit -p/-c outside the agent's scope (the unfiltered form
		// never 403s — the server narrows it silently).
		fail(8, "next: %s", apiErr(data, "out of scope"))
	case st == 401:
		fail(9, "next: %s", apiErr(data, "invalid or revoked token"))
	default:
		fail(1, "next: %s", apiErr(data, "error"))
	}
}

// cmdStatus sets the status of one or more tasks: am status <id...> <status>.
func cmdStatus(c *Client, a Args) {
	if len(a.pos) < 2 || !validStatus[a.at(len(a.pos)-1)] {
		usageErr("usage: am status <id...> <todo|doing|blocked|done>")
	}
	st := a.at(len(a.pos) - 1)
	bulkPatch(c, "status", a.pos[:len(a.pos)-1], map[string]any{"status": st})
}

// cmdAssign reassigns one or more tasks: am assign <id...> <agent|me|->.
func cmdAssign(c *Client, a Args) {
	if len(a.pos) < 2 {
		usageErr("usage: am assign <id...> <agent|me|->")
	}
	who := a.at(len(a.pos) - 1)
	bulkPatch(c, "assign", a.pos[:len(a.pos)-1], map[string]any{"assignee": resolveWho(who)})
}

// bulkPatch PATCHes each id in turn — a client-side loop, so each task gets
// its own event (the dashboard feed stays per-task). Server down aborts
// immediately (exit 6); any other failure prints one stderr line per id and
// CONTINUES; the final exit code is the FIRST failure's mapping (0 if none).
func bulkPatch(c *Client, verb string, ids []string, patch map[string]any) {
	bulkDo(c, verb, "PATCH", "", ids, patch)
}

// bulkDo sends one request per id to /api/tasks/<id><suffix>.
func bulkDo(c *Client, verb, method, suffix string, ids []string, body map[string]any) {
	firstFail := 0
	for _, id := range ids {
		st, data := c.do(method, "/api/tasks/"+id+suffix, body) // server down exits 6 inside do()
		if code := exitCodeFor(st); code != 0 {
			fmt.Fprintf(os.Stderr, "%s: #%s %s\n", verb, id, apiErr(data, "error "+strconv.Itoa(st)))
			if firstFail == 0 {
				firstFail = code
			}
		}
	}
	if firstFail != 0 {
		osExit(firstFail)
	}
}

// cmdMove moves tasks to another project. -p must be given: falling back to
// AGENTMAN_PROJECT would move tasks to a board the caller never named.
func cmdMove(c *Client, a Args) {
	if len(a.pos) == 0 || a.flag("project") == "" {
		usageErr("usage: am move <id...> -p <project>")
	}
	bulkDo(c, "move", "POST", "/move", a.pos, map[string]any{"project": a.flag("project")})
}

func cmdNote(c *Client, a Args) {
	id := needID(a, "note")
	body := a.at(1)
	if strings.TrimSpace(body) == "" {
		usageErr("usage: am note <id> \"text\"   (use -- before text that starts with '-')")
	}
	c.doOrFail("POST", "/api/tasks/"+id+"/comments", map[string]any{"body": body})
}

func cmdEdit(c *Client, a Args) {
	id := needID(a, "edit")
	patch := map[string]any{}
	if v := a.flag("title"); v != "" {
		patch["title"] = v
	}
	if v, ok := a.flags["body"]; ok {
		patch["body"] = v
	}
	if v := a.flag("priority"); v != "" {
		patch["priority"] = priorityArg(v)
	}
	// All repeated --meta flags ride in this ONE PATCH (one tx, one event);
	// `--meta k=` removes the key.
	if m := parseMetaFlags(a, true); len(m) > 0 {
		patch["meta"] = m
	}
	if len(patch) == 0 {
		usageErr("edit: nothing to change (use --title/--body/--priority/--meta)")
	}
	c.doOrFail("PATCH", "/api/tasks/"+id, patch)
}

func cmdDrop(c *Client, a Args) {
	id := needID(a, "drop")
	c.doOrFail("PATCH", "/api/tasks/"+id, map[string]any{"assignee": "", "status": "todo"})
}

// cmdRm hard-deletes a task. Silent success (scriptable for agents).
func cmdRm(c *Client, a Args) {
	id := needID(a, "rm")
	c.doOrFail("DELETE", "/api/tasks/"+id, nil)
}

func cmdProjects(c *Client, a Args) {
	path := "/api/projects"
	if a.has("all") {
		path += "?archived=true"
	}
	data := c.doOrFail("GET", path, nil)
	var ps []Project
	decodeResp(data, &ps)
	if a.has("json") {
		printJSON(ps)
		return
	}
	for _, p := range ps {
		archived := ""
		if p.ArchivedAt != "" {
			archived = " (archived)"
		}
		fmt.Printf("%-10s %-20s todo:%d doing:%d blocked:%d done:%d%s\n",
			p.Slug, trunc(p.Name, 20), p.Counts["todo"], p.Counts["doing"], p.Counts["blocked"], p.Counts["done"], archived)
	}
}

func cmdProject(c *Client, a Args) {
	switch a.at(0) {
	case "new":
		if a.at(1) == "" {
			usageErr("usage: am project new <slug> [name] -c <category>")
		}
		cat := categoryFor(a)
		if cat == "" {
			fail(5, "no category: pass -c <slug> or set AGENTMAN_CATEGORY")
		}
		slug := a.at(1)
		name := slug
		if a.at(2) != "" {
			name = a.at(2)
		}
		data := c.doOrFail("POST", "/api/projects", map[string]any{"slug": slug, "name": name, "category": cat})
		var p Project
		decodeResp(data, &p)
		fmt.Println(p.Slug)
	case "edit":
		slug := a.at(1)
		if slug == "" {
			usageErr("usage: am project edit <slug> [--slug NEW] [--name N] [--vault-id X] [--vault-path Y]")
		}
		patch := map[string]any{}
		if v := a.flag("slug"); v != "" {
			patch["slug"] = v
		}
		if v := a.flag("name"); v != "" {
			patch["name"] = v
		}
		// ok-form so empty values clear the vault binding (cmdEdit --body precedent).
		if v, ok := a.flags["vault-id"]; ok {
			patch["vault_project_id"] = v
		}
		if v, ok := a.flags["vault-path"]; ok {
			patch["vault_path"] = v
		}
		if len(patch) == 0 {
			usageErr("project edit: nothing to change (use --slug/--name/--vault-id/--vault-path)")
		}
		c.doOrFail("PATCH", "/api/projects/"+slug, patch)
	case "archive":
		if a.at(1) == "" {
			usageErr("usage: am project archive <slug>")
		}
		c.doOrFail("POST", "/api/projects/"+a.at(1)+"/archive", nil)
	case "unarchive":
		if a.at(1) == "" {
			usageErr("usage: am project unarchive <slug>")
		}
		c.doOrFail("POST", "/api/projects/"+a.at(1)+"/unarchive", nil)
	case "rm":
		slug := a.at(1)
		if slug == "" {
			usageErr("usage: am project rm <slug> --yes")
		}
		if !a.has("yes") {
			usageErr("am project rm <slug> --yes  (deletes the project and ALL its tasks/comments)")
		}
		c.doOrFail("DELETE", "/api/projects/"+slug, nil)
	default:
		usageErr("usage: am project <new|edit|archive|unarchive|rm> ...")
	}
}

func cmdCategories(c *Client, a Args) {
	path := "/api/categories"
	if a.has("all") {
		path += "?archived=true"
	}
	data := c.doOrFail("GET", path, nil)
	var cs []Category
	decodeResp(data, &cs)
	if a.has("json") {
		printJSON(cs)
		return
	}
	for _, cat := range cs {
		archived := ""
		if cat.ArchivedAt != "" {
			archived = " (archived)"
		}
		fmt.Printf("%-10s %-20s%s\n", cat.Slug, trunc(cat.Name, 20), archived)
	}
}

func cmdCategory(c *Client, a Args) {
	switch a.at(0) {
	case "new":
		if a.at(1) == "" {
			usageErr("usage: am category new <slug> [name]")
		}
		slug := a.at(1)
		name := slug
		if a.at(2) != "" {
			name = a.at(2)
		}
		data := c.doOrFail("POST", "/api/categories", map[string]any{"slug": slug, "name": name})
		var cat Category
		decodeResp(data, &cat)
		fmt.Println(cat.Slug)
	case "archive":
		if a.at(1) == "" {
			usageErr("usage: am category archive <slug>")
		}
		c.doOrFail("POST", "/api/categories/"+a.at(1)+"/archive", nil)
	case "unarchive":
		if a.at(1) == "" {
			usageErr("usage: am category unarchive <slug>")
		}
		c.doOrFail("POST", "/api/categories/"+a.at(1)+"/unarchive", nil)
	default:
		usageErr("usage: am category <new|archive|unarchive> ...")
	}
}

func cmdToken(c *Client, a Args) {
	switch a.at(0) {
	case "new":
		scope := a.flag("scope")
		if scope == "" {
			usageErr("usage: am token new --scope <category[/project]>")
		}
		data := tokenDo(c, "POST", "/api/tokens", map[string]any{"scope": scope})
		var resp struct {
			ID    string `json:"id"`
			Scope string `json:"scope"`
			Token string `json:"token"`
		}
		decodeResp(data, &resp)
		if resp.Token == "" { // never overwrite a stored token with an empty one
			fail(1, "token new: server response has no token")
		}
		// Plaintext on stdout line 1 so `tok=$(am token new --scope work)` works.
		// Printed BEFORE persisting: the server returns it exactly once, so a
		// failed write must not lose it.
		fmt.Println(resp.Token)
		// Persist the token into the identity record (merge — never clobber the
		// existing agent/scope), so future commands send it automatically.
		storeToken(resp.Token)
		// The hint goes to stderr so it never pollutes the captured value.
		fmt.Fprintln(os.Stderr, "stored in identity; sent as Authorization: Bearer on future requests")
	case "ls":
		data := tokenDo(c, "GET", "/api/tokens", nil)
		var toks []Token
		decodeResp(data, &toks)
		if a.has("json") {
			printJSON(toks)
			return
		}
		for _, t := range toks {
			revoked := ""
			if t.RevokedAt != "" {
				revoked = " (revoked)"
			}
			fmt.Printf("%-19s %-20s %-24s%s\n", t.ID, trunc(t.Scope().String(), 20), t.CreatedAt, revoked)
		}
	case "revoke":
		if a.at(1) == "" {
			usageErr("usage: am token revoke <id>")
		}
		tokenDo(c, "POST", "/api/tokens/"+a.at(1)+"/revoke", nil)
	default:
		usageErr("usage: am token <new|ls|revoke> ...")
	}
}

// tokenDo runs a token-admin request. Token admin needs an unscoped caller and
// every token is scope-bound, so from an identity that already holds a token
// (e.g. the directory where `am token new` stored one) the server answers
// 403, or 401 once that token is revoked. Say where to run it instead.
func tokenDo(c *Client, method, path string, body any) []byte {
	st, data := c.do(method, path, body)
	if c.token != "" && (st == 401 || st == 403) {
		fail(exitCodeFor(st), "token: %s — this identity holds a scope token; manage tokens from an identity without one (another directory, or AGENTMAN_AGENT_FILE=<other file>)",
			apiErr(data, "error "+strconv.Itoa(st)))
	}
	return c.orFail(st, data)
}

// storeToken merges a freshly-minted token into this directory's identity
// file without disturbing its agent id or scope. It reads the FILE's values,
// not the env-merged ones, so an AGENTMAN_AGENT/AGENTMAN_SCOPE in the minting
// shell is never persisted. With no identity file yet (token minted before
// `am init`) it writes {"token":"..."}, which resolveIdentity reads back as a
// token; a later `am init` overwrites it (the token is re-mintable).
func storeToken(token string) {
	rec := readIdentityFile()
	rec.Token = token
	b, err := json.Marshal(rec)
	if err == nil {
		err = writeIdentityFile(b)
	}
	if err != nil {
		fail(1, "token new: the token printed above was NOT stored in the identity file: %v", err)
	}
}

// ---------- formatting helpers ----------

// taskLine formats one ls row; self is the caller's agent id (rendered @me).
func taskLine(t Task, showProj bool, self string) string {
	line := fmt.Sprintf("%-4d %-5s %-36s %s", t.ID, statusShort(t.Status), trunc(t.Title, 36), assignee(t.Assignee, self))
	if t.NComments > 0 {
		line += fmt.Sprintf(" (%dc)", t.NComments)
	}
	if t.NOpenPrereqs > 0 {
		line += fmt.Sprintf(" [blk:%d]", t.NOpenPrereqs)
	} else if t.NPrereqs > 0 {
		line += " [ready]"
	}
	if showProj {
		line += " " + t.Project
	}
	return line
}

func cmdDep(c *Client, a Args) {
	sub := a.at(0)
	switch sub {
	case "add":
		id := a.at(1)
		if id == "" {
			usageErr("usage: am dep add <id> <prereq> [prereq…]")
		}
		prereqs := a.pos[2:] // remaining positionals
		if len(prereqs) == 0 {
			usageErr("usage: am dep add <id> <prereq> [prereq…]")
		}
		for _, prereq := range prereqs {
			c.doOrFail("POST", "/api/tasks/"+id+"/deps", map[string]any{"depends_on": prereq})
		}
	case "rm":
		id := a.at(1)
		prereq := a.at(2)
		if id == "" || prereq == "" {
			usageErr("usage: am dep rm <id> <prereq>")
		}
		c.doOrFail("DELETE", "/api/tasks/"+id+"/deps/"+prereq, nil)
	default:
		usageErr("usage: am dep <add|rm> ...")
	}
}

// cmdLabel adds/removes/prints task labels. It takes RAW argv (not parse()),
// because parse() would treat a removal token like "-bar" as a value flag and
// swallow the next token. Dispatched in main.go before the parse() call.
//   - `am label <id>` prints the task's labels, space-separated, on one line.
//   - `am label <id> +foo bar -baz` adds foo and bar, removes baz (silent success).
func cmdLabel(c *Client, argv []string) {
	const usage = "usage: am label <id> [+add ...] [-remove ...]"
	if len(argv) == 0 {
		usageErr(usage)
	}
	id := argv[0]
	if len(argv) == 1 {
		data := c.doOrFail("GET", "/api/tasks/"+id, nil)
		var t Task
		decodeResp(data, &t)
		if len(t.Labels) > 0 {
			fmt.Println(strings.Join(t.Labels, " "))
		}
		return
	}
	for _, tok := range argv[1:] {
		if strings.HasPrefix(tok, "--") {
			fail(5, usage)
		}
		if tok == "-p" || tok == "-c" {
			fail(5, tok+" is a global flag, not a label removal; "+usage)
		}
		remove := strings.HasPrefix(tok, "-")
		l := strings.TrimPrefix(strings.TrimPrefix(tok, "-"), "+")
		if l == "" {
			fail(5, usage)
		}
		if remove {
			c.doOrFail("DELETE", "/api/tasks/"+id+"/labels/"+url.PathEscape(l), nil)
		} else {
			c.doOrFail("POST", "/api/tasks/"+id+"/labels", map[string]any{"label": l})
		}
	}
}

func statusShort(s string) string {
	if s == "blocked" {
		return "block"
	}
	return s
}

// assignee renders an assignee for display; self is the caller's agent id.
func assignee(s, self string) string {
	switch {
	case s == "":
		return "-"
	case s == self:
		return "@me"
	default:
		return "@" + s
	}
}

// resolveWho maps the CLI tokens "me" and "-" to a concrete assignee value.
func resolveWho(s string) string {
	switch s {
	case "me":
		if me() == "" {
			fail(5, "set AGENTMAN_AGENT to assign to me")
		}
		return me()
	case "-", "none":
		return ""
	default:
		return s
	}
}

func needID(a Args, verb string) string {
	if a.at(0) == "" {
		usageErr("usage: am %s <id> ...", verb)
	}
	return a.at(0)
}

func trunc(s string, n int) string {
	r := []rune(strings.ReplaceAll(s, "\n", " ")) // runes, so a cut never splits a UTF-8 sequence
	if len(r) <= n {
		return string(r)
	}
	if n <= 1 {
		return string(r[:n])
	}
	return string(r[:n-1]) + "…"
}

func shortTime(iso string) string {
	if len(iso) >= 16 {
		return strings.Replace(iso[:16], "T", " ", 1)
	}
	return iso
}

// priorityArg parses --priority; a non-integer is a usage error (the server
// validates the range).
func priorityArg(s string) int {
	n, err := strconv.Atoi(s)
	if err != nil {
		usageErr("--priority must be an integer (got %q)", s)
	}
	return n
}

func plural(n int) string {
	if n == 1 {
		return ""
	}
	return "s"
}

func printJSON(v any) {
	b, err := json.Marshal(v)
	if err != nil {
		fail(1, "agentman: %v", err)
	}
	fmt.Println(string(b))
}

// decodeResp decodes a 2xx response body into v. A body that is not the
// expected JSON exits 1, so a proxy page or API drift never reads as a
// zero-valued success (task id 0, empty token).
func decodeResp(data []byte, v any) {
	if err := json.Unmarshal(data, v); err != nil {
		fail(1, "agentman: bad response from server: %v", err)
	}
}

func fail(code int, format string, args ...any) {
	fmt.Fprintf(os.Stderr, format+"\n", args...)
	osExit(code)
}

// usageErr reports a missing or malformed argument. Every usage error exits 5
// ("invalid"), whatever the verb.
func usageErr(format string, args ...any) { fail(5, format, args...) }

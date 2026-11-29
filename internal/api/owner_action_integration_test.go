package api_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/google/uuid"
)

const (
	dismissBody  = `{"confirmation":"Dismiss uncertain upload"}`
	discardBody  = `{"confirmation":"Discard staged original"}`
	dismissAudit = "Uncertain upload dismissed"
	discardAudit = "Discard of expired staged original authorized"
)

// ownerState is everything an owner action may change, plus the provider calls made.
type ownerState struct {
	status      string
	staging     string
	mediaID     string
	audits      int
	discards    int
	outbox      int
	googleCalls int
}

// snapshot reads the image, its audit and outbox rows, and the provider call log.
func (r *recovery) snapshot(t *testing.T) ownerState {
	t.Helper()
	var s ownerState
	var staging, mediaID *string
	if err := r.db.Pool.QueryRow(
		r.ctx,
		`SELECT "uploadStatus"::text, "stagingPath", "googleMediaItemId" FROM "Image" WHERE id = $1`,
		r.imageID,
	).Scan(&s.status, &staging, &mediaID); err != nil {
		t.Fatal(err)
	}
	if staging != nil {
		s.staging = *staging
	}
	if mediaID != nil {
		s.mediaID = *mediaID
	}
	queries := []struct {
		sql string
		dst *int
	}{
		{`SELECT COUNT(*) FROM "AuditLog" WHERE "targetId" = $1`, &s.audits},
		{`SELECT COUNT(*) FROM "OutboxEvent" WHERE "aggregateId" = $1 AND "eventType" = 'DISCARD'`, &s.discards},
		{`SELECT COUNT(*) FROM "OutboxEvent" WHERE "aggregateId" = $1`, &s.outbox},
	}
	for _, q := range queries {
		if err := r.db.Pool.QueryRow(r.ctx, q.sql, r.imageID).Scan(q.dst); err != nil {
			t.Fatal(err)
		}
	}
	s.googleCalls = r.fake.callCount()
	return s
}

// auditCount counts audit rows with one action for the image.
func (r *recovery) auditCount(t *testing.T, action string) int {
	t.Helper()
	var n int
	if err := r.db.Pool.QueryRow(
		r.ctx,
		`SELECT COUNT(*) FROM "AuditLog" WHERE "targetId" = $1 AND "action" = $2`,
		r.imageID, action,
	).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// lastAttemptStatus returns the status of the newest ledger row for the image.
func (r *recovery) lastAttemptStatus(t *testing.T) string {
	t.Helper()
	statuses := r.attemptStatuses(t)
	if len(statuses) == 0 {
		t.Fatal("expected at least one upload attempt")
	}
	return statuses[len(statuses)-1]
}

// ownerWrite sends a browser write with the given session, Origin and gallery header.
func ownerWrite(handler http.Handler, path, body, session, origin string, gallery bool) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	if gallery {
		req.Header.Set("X-Gallery-Request", "1")
	}
	if session != "" {
		req.AddCookie(&http.Cookie{Name: "session", Value: session})
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}

// jobItem returns the owner's queue projection of one image.
func jobItem(t *testing.T, srv integrationEnv, imageID string) map[string]any {
	t.Helper()
	rec := apiRequest(srv.handler, "GET", "/api/v1/jobs", "", srv.session)
	if rec.Code != 200 {
		t.Fatalf("jobs: %d %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Items []map[string]any `json:"items"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	for _, it := range body.Items {
		if it["id"] == imageID {
			return it
		}
	}
	t.Fatalf("image %s missing from jobs list", imageID)
	return nil
}

// expectedFilenameOf returns the queue's expectedFilename for the image.
func expectedFilenameOf(t *testing.T, srv integrationEnv, imageID string) string {
	t.Helper()
	name, _ := jobItem(t, srv, imageID)["expectedFilename"].(string)
	if name == "" {
		t.Fatal("jobs projection has no expectedFilename")
	}
	return name
}

// requeueReconcile adds the RECONCILE row the owner's Reconcile button queues.
func requeueReconcile(t *testing.T, srv integrationEnv, r *recovery) {
	t.Helper()
	rec := apiRequest(srv.handler, "POST", "/api/v1/jobs/"+r.imageID+"/retry", "", srv.session)
	if rec.Code != 200 {
		t.Fatalf("reconcile request: %d %s", rec.Code, rec.Body.String())
	}
}

// installRejectingTrigger makes every insert matching condition fail, so the owner action must roll back.
func installRejectingTrigger(t *testing.T, r *recovery, name, table, condition string) {
	t.Helper()
	fn := `CREATE OR REPLACE FUNCTION rivosnap_test_reject() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'rivosnap test: forced failure'; END $$`
	stmts := []string{
		fn,
		`CREATE TRIGGER ` + name + ` BEFORE INSERT ON "` + table + `" FOR EACH ROW WHEN (` + condition + `) EXECUTE FUNCTION rivosnap_test_reject()`,
	}
	for _, s := range stmts {
		if _, err := r.db.Pool.Exec(r.ctx, s); err != nil {
			t.Fatalf("install trigger: %v", err)
		}
	}
	t.Cleanup(func() {
		_, _ = r.db.Pool.Exec(r.ctx, `DROP TRIGGER IF EXISTS `+name+` ON "`+table+`"`)
		_, _ = r.db.Pool.Exec(r.ctx, `DROP FUNCTION IF EXISTS rivosnap_test_reject()`)
	})
}

// Reconcile (one, zero, multiple matches): only a unique filename match may become SYNCED,
// and no uncertain path creates media. The filename comes from the queue projection.
func TestReconcileOneZeroMultipleMatches(t *testing.T) {
	cases := []struct {
		name       string
		matches    int
		wantStatus string
		wantMedia  string
	}{
		{"one match adopts the item", 1, "SYNCED", "item-1"},
		{"zero matches stay under review", 0, "NEEDS_REVIEW", ""},
		{"multiple matches stay under review", 2, "NEEDS_REVIEW", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := integrationServer(t)
			r := attachRecovery(t, srv, "NEEDS_REVIEW", false)
			name := expectedFilenameOf(t, srv, r.imageID)
			for range tc.matches {
				r.fake.created = append(r.fake.created, name)
			}
			requeueReconcile(t, srv, r)
			r.runNext(t, "RECONCILE")

			st := r.snapshot(t)
			if st.status != tc.wantStatus || st.mediaID != tc.wantMedia {
				t.Fatalf("got status %s media %q, want %s %q", st.status, st.mediaID, tc.wantStatus, tc.wantMedia)
			}
			if _, albums, uploads, creates := r.fake.counts(); albums != 0 || uploads != 0 || creates != 0 {
				t.Fatalf("reconcile must not create albums, upload or batchCreate: albums=%d uploads=%d creates=%d", albums, uploads, creates)
			}
		})
	}
}

// Expected filenames must match the names the worker computes. An image upload sends the queue's
// filename to Google. QuickTime and MIME-less rows cannot pass inspection in this harness, so the
// reconcile lookup stands in: it adopts only an item whose filename equals the worker's own name.
func TestExpectedFilenameMatchesWorkerFilename(t *testing.T) {
	t.Run("image upload sends the advertised filename", func(t *testing.T) {
		srv := integrationServer(t)
		r := attachRecovery(t, srv, "RETRY_PENDING", true)
		r.readyForUpload(t)
		want := expectedFilenameOf(t, srv, r.imageID)
		if !strings.HasSuffix(want, ".png") {
			t.Fatalf("PNG expectedFilename must end in .png, got %q", want)
		}
		r.runNext(t, "PROCESS")
		if len(r.fake.created) != 1 || r.fake.created[0] != want {
			t.Fatalf("upload filename %v, want %q", r.fake.created, want)
		}
	})

	cases := []struct {
		name      string
		mediaType string
		mimeType  *string
		suffix    string
	}{
		{"QuickTime video", "VIDEO", ptr("video/quicktime"), ".mov"},
		{"video without MIME falls back to mp4", "VIDEO", nil, ".mp4"},
		{"image without MIME falls back to jpg", "IMAGE", nil, ".jpg"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := integrationServer(t)
			r := attachRecovery(t, srv, "NEEDS_REVIEW", false)
			if _, err := r.db.Pool.Exec(r.ctx, `UPDATE "Image" SET "mediaType" = $1, "mimeType" = $2 WHERE id = $3`, tc.mediaType, tc.mimeType, r.imageID); err != nil {
				t.Fatal(err)
			}
			want := expectedFilenameOf(t, srv, r.imageID)
			if !strings.HasSuffix(want, tc.suffix) {
				t.Fatalf("expectedFilename must end in %s, got %q", tc.suffix, want)
			}
			r.fake.created = append(r.fake.created, want)
			requeueReconcile(t, srv, r)
			r.runNext(t, "RECONCILE")
			if st := r.snapshot(t); st.status != "SYNCED" || st.mediaID != "item-1" {
				t.Fatalf("worker name differs from the advertised %q: %+v", want, st)
			}
		})
	}
}

func ptr(s string) *string { return &s }

// setSevenDayPolicy sets the owner's failed-days retention to the production default. The
// integration fixture leaves it at 0, which would make every row expired.
func setSevenDayPolicy(t *testing.T, r *recovery) {
	t.Helper()
	if _, err := r.db.Pool.Exec(r.ctx, `UPDATE "Owner" SET "settings" = '{"failedDays": 7}'::jsonb WHERE id = 1`); err != nil {
		t.Fatal(err)
	}
}

// Queue inspection: the album is labelled as the current mapping, and an unmapped group says so.
func TestJobsInspectionMetadata(t *testing.T) {
	srv := integrationServer(t)
	r := attachRecovery(t, srv, "NEEDS_REVIEW", false)
	item := jobItem(t, srv, r.imageID)
	group, _ := item["group"].(map[string]any)
	if group["googleAlbumId"] != "album-existing" {
		t.Fatalf("mapped album: got %v", group["googleAlbumId"])
	}
	if got := item["expectedFilename"]; got != "line-"+r.imageID+".jpg" {
		t.Fatalf("image without MIME: got %v", got)
	}

	r.clearAlbum(t)
	group, _ = jobItem(t, srv, r.imageID)["group"].(map[string]any)
	if v, ok := group["googleAlbumId"]; !ok || v != nil {
		t.Fatalf("unmapped album must be null, got %v", group["googleAlbumId"])
	}
}

// Dismissal with a staged original: state, audit and DISCARD are written, bytes survive until the worker runs,
// and the worker removes the file without any provider call.
func TestDismissWithStagingDefersDeletionToWorker(t *testing.T) {
	srv := integrationServer(t)
	r := attachRecovery(t, srv, "NEEDS_REVIEW", true)
	path := r.setOriginal(t, makeTestPNG(t))
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	calls := r.fake.callCount()

	rec := apiRequest(srv.handler, "POST", "/api/v1/jobs/"+r.imageID+"/dismiss", dismissBody, srv.session)
	if rec.Code != 200 {
		t.Fatalf("dismiss: %d %s", rec.Code, rec.Body.String())
	}
	st := r.snapshot(t)
	if st.status != "UNRECOVERABLE" || st.staging != "" || st.discards != 1 || st.audits != 1 {
		t.Fatalf("after dismiss: %+v", st)
	}
	if n := r.auditCount(t, dismissAudit); n != 1 {
		t.Fatalf("expected one dismissal audit row, got %d", n)
	}
	if after, err := os.ReadFile(path); err != nil || !bytes.Equal(before, after) {
		t.Fatalf("handler must not touch the file: err=%v", err)
	}

	r.runNext(t, "DISCARD")
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("worker must remove the staged original, stat err=%v", err)
	}
	st = r.snapshot(t)
	if st.discards != 0 || st.googleCalls != calls {
		t.Fatalf("DISCARD must finish without provider calls: %+v (calls before %d)", st, calls)
	}
	if deletes := r.fake.callsWith("DELETE "); len(deletes) != 0 {
		t.Fatalf("dismissal must never delete from Google: %v", deletes)
	}
}

func TestDismissWithoutStagingEmitsNoDeletion(t *testing.T) {
	srv := integrationServer(t)
	r := attachRecovery(t, srv, "NEEDS_REVIEW", false)
	rec := apiRequest(srv.handler, "POST", "/api/v1/jobs/"+r.imageID+"/dismiss", dismissBody, srv.session)
	if rec.Code != 200 {
		t.Fatalf("dismiss: %d %s", rec.Code, rec.Body.String())
	}
	st := r.snapshot(t)
	if st.status != "UNRECOVERABLE" || st.discards != 0 || st.audits != 1 {
		t.Fatalf("after dismiss without staging: %+v", st)
	}
}

// Expired discard vs unexpired rejection, and the ordinary FAILED discard path.
func TestExpiredDiscardVersusUnexpiredRejection(t *testing.T) {
	t.Run("unexpired NEEDS_REVIEW is rejected without changes", func(t *testing.T) {
		srv := integrationServer(t)
		r := attachRecovery(t, srv, "NEEDS_REVIEW", true)
		setSevenDayPolicy(t, r)
		path := r.setOriginal(t, makeTestPNG(t))
		before := r.snapshot(t)
		rec := apiRequest(srv.handler, "POST", "/api/v1/jobs/"+r.imageID+"/discard", discardBody, srv.session)
		if rec.Code != 409 {
			t.Fatalf("unexpired discard: expected 409, got %d %s", rec.Code, rec.Body.String())
		}
		if after := r.snapshot(t); after != before {
			t.Fatalf("rejected discard changed state: before %+v after %+v", before, after)
		}
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("rejected discard removed the original: %v", err)
		}
	})

	t.Run("expired NEEDS_REVIEW ends reconciliation too", func(t *testing.T) {
		srv := integrationServer(t)
		r := attachRecovery(t, srv, "NEEDS_REVIEW", false)
		setSevenDayPolicy(t, r)
		r.setOriginal(t, makeTestPNG(t))
		if _, err := r.db.Pool.Exec(r.ctx, `UPDATE "Image" SET "createdAt" = NOW() - INTERVAL '30 days' WHERE id = $1`, r.imageID); err != nil {
			t.Fatal(err)
		}
		r.fake.created = append(r.fake.created, expectedFilenameOf(t, srv, r.imageID))
		requeueReconcile(t, srv, r)
		calls := r.fake.callCount()

		rec := apiRequest(srv.handler, "POST", "/api/v1/jobs/"+r.imageID+"/discard", discardBody, srv.session)
		if rec.Code != 200 {
			t.Fatalf("expired discard: %d %s", rec.Code, rec.Body.String())
		}
		st := r.snapshot(t)
		if st.status != "UNRECOVERABLE" || st.staging != "" || st.discards != 1 {
			t.Fatalf("after expired discard: %+v", st)
		}
		if n := r.auditCount(t, discardAudit); n != 1 {
			t.Fatalf("expected one discard audit row, got %d", n)
		}
		r.runNext(t, "RECONCILE")
		if st := r.snapshot(t); st.status != "UNRECOVERABLE" || st.mediaID != "" || st.googleCalls != calls {
			t.Fatalf("queued reconcile must end without Google calls or restoring the row: %+v", st)
		}
	})

	t.Run("expired FAILED discard is unchanged", func(t *testing.T) {
		srv := integrationServer(t)
		r := attachRecovery(t, srv, "FAILED", false)
		setSevenDayPolicy(t, r)
		r.setOriginal(t, makeTestPNG(t))
		if _, err := r.db.Pool.Exec(r.ctx, `UPDATE "Image" SET "createdAt" = NOW() - INTERVAL '30 days' WHERE id = $1`, r.imageID); err != nil {
			t.Fatal(err)
		}
		rec := apiRequest(srv.handler, "POST", "/api/v1/jobs/"+r.imageID+"/discard", discardBody, srv.session)
		if rec.Code != 200 {
			t.Fatalf("expired FAILED discard: %d %s", rec.Code, rec.Body.String())
		}
		if st := r.snapshot(t); st.status != "UNRECOVERABLE" || st.staging != "" || st.discards != 1 {
			t.Fatalf("after FAILED discard: %+v", st)
		}
	})
}

// An ordinary FAILED retry still re-enters the upload pipeline and never reconciles.
func TestOrdinaryFailedRetryUnchanged(t *testing.T) {
	srv := integrationServer(t)
	r := attachRecovery(t, srv, "FAILED", false)
	rec := apiRequest(srv.handler, "POST", "/api/v1/jobs/"+r.imageID+"/retry", "", srv.session)
	if rec.Code != 200 {
		t.Fatalf("retry: %d %s", rec.Code, rec.Body.String())
	}
	if st := r.row(t); st.status != "RETRY_PENDING" {
		t.Fatalf("expected RETRY_PENDING, got %+v", st)
	}
	if n := r.countOutbox(t, "PROCESS"); n != 1 {
		t.Fatalf("expected one PROCESS row, got %d", n)
	}
	if n := r.countOutbox(t, "RECONCILE"); n != 0 {
		t.Fatalf("FAILED retry must not queue RECONCILE, got %d", n)
	}
}

// Unauthorized, cross-origin, unconfirmed and oversized writes change nothing.
func TestOwnerWritesRejectedWithoutAuthorityOrConfirmation(t *testing.T) {
	srv := integrationServer(t)
	r := attachRecovery(t, srv, "NEEDS_REVIEW", true)
	path := r.setOriginal(t, makeTestPNG(t))
	before := r.snapshot(t)
	dismissPath := "/api/v1/jobs/" + r.imageID + "/dismiss"
	discardPath := "/api/v1/jobs/" + r.imageID + "/discard"
	oversized := `{"confirmation":"` + strings.Repeat("x", 1<<20) + `"}`

	cases := []struct {
		name    string
		path    string
		body    string
		session string
		origin  string
		gallery bool
		want    int
	}{
		{"no session cookie", dismissPath, dismissBody, "", "http://localhost", true, 401},
		{"cross-origin write", dismissPath, dismissBody, srv.session, "https://evil.example", true, 403},
		{"missing Origin", dismissPath, dismissBody, srv.session, "", true, 403},
		{"missing gallery header", dismissPath, dismissBody, srv.session, "http://localhost", false, 403},
		{"cross-origin discard", discardPath, discardBody, srv.session, "https://evil.example", true, 403},
		{"wrong dismiss confirmation", dismissPath, `{"confirmation":"nope"}`, srv.session, "http://localhost", true, 400},
		{"missing dismiss body", dismissPath, "", srv.session, "http://localhost", true, 400},
		{"discard confirmation sent to dismiss", dismissPath, discardBody, srv.session, "http://localhost", true, 400},
		{"dismiss confirmation sent to discard", discardPath, dismissBody, srv.session, "http://localhost", true, 400},
		{"oversized body", dismissPath, oversized, srv.session, "http://localhost", true, 400},
	}
	for _, tc := range cases {
		rec := ownerWrite(srv.handler, tc.path, tc.body, tc.session, tc.origin, tc.gallery)
		if rec.Code != tc.want {
			t.Fatalf("%s: expected %d, got %d %s", tc.name, tc.want, rec.Code, rec.Body.String())
		}
	}
	if after := r.snapshot(t); after != before {
		t.Fatalf("rejected writes changed state: before %+v after %+v", before, after)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("rejected writes removed the original: %v", err)
	}
}

func TestOwnerActionUnknownAndMalformedIDs(t *testing.T) {
	srv := integrationServer(t)
	r := attachRecovery(t, srv, "NEEDS_REVIEW", false)
	before := r.snapshot(t)
	if rec := apiRequest(srv.handler, "POST", "/api/v1/jobs/"+uuid.NewString()+"/dismiss", dismissBody, srv.session); rec.Code != 404 {
		t.Fatalf("unknown ID: expected 404, got %d %s", rec.Code, rec.Body.String())
	}
	if rec := apiRequest(srv.handler, "POST", "/api/v1/jobs/not-a-uuid/dismiss", dismissBody, srv.session); rec.Code != 400 {
		t.Fatalf("malformed ID: expected 400, got %d", rec.Code)
	}
	if after := r.snapshot(t); after != before {
		t.Fatalf("unknown or malformed IDs changed another row: %+v", after)
	}
}

// Repeated and stale dismissals answer 409 and emit no audit or DISCARD event.
func TestRepeatedAndStaleDismissalsAreConflicts(t *testing.T) {
	t.Run("repeated dismissal", func(t *testing.T) {
		srv := integrationServer(t)
		r := attachRecovery(t, srv, "NEEDS_REVIEW", false)
		r.setOriginal(t, makeTestPNG(t))
		if rec := apiRequest(srv.handler, "POST", "/api/v1/jobs/"+r.imageID+"/dismiss", dismissBody, srv.session); rec.Code != 200 {
			t.Fatalf("first dismiss: %d %s", rec.Code, rec.Body.String())
		}
		first := r.snapshot(t)
		rec := apiRequest(srv.handler, "POST", "/api/v1/jobs/"+r.imageID+"/dismiss", dismissBody, srv.session)
		if rec.Code != 409 {
			t.Fatalf("repeat dismiss: expected 409, got %d %s", rec.Code, rec.Body.String())
		}
		if after := r.snapshot(t); after != first {
			t.Fatalf("repeat dismiss emitted work: before %+v after %+v", first, after)
		}
	})

	t.Run("dismiss after reconcile already synced the row", func(t *testing.T) {
		srv := integrationServer(t)
		r := attachRecovery(t, srv, "NEEDS_REVIEW", false)
		r.setOriginal(t, makeTestPNG(t))
		r.fake.created = append(r.fake.created, expectedFilenameOf(t, srv, r.imageID))
		requeueReconcile(t, srv, r)
		r.runNext(t, "RECONCILE")
		before := r.snapshot(t)
		if before.status != "SYNCED" || before.mediaID != "item-1" {
			t.Fatalf("reconcile should have synced the row: %+v", before)
		}
		rec := apiRequest(srv.handler, "POST", "/api/v1/jobs/"+r.imageID+"/dismiss", dismissBody, srv.session)
		if rec.Code != 409 {
			t.Fatalf("stale dismiss: expected 409, got %d %s", rec.Code, rec.Body.String())
		}
		if after := r.snapshot(t); after != before {
			t.Fatalf("stale dismiss must not clear the synced original: before %+v after %+v", before, after)
		}
	})
}

// Both orderings of a reconcile and a dismissal, plus the in-flight case where the dismissal commits
// while the reconcile is waiting on Google.
func TestReconcileAndDismissRaceOrderings(t *testing.T) {
	t.Run("dismissal first, queued reconcile cannot restore the row", func(t *testing.T) {
		srv := integrationServer(t)
		r := attachRecovery(t, srv, "NEEDS_REVIEW", false)
		r.fake.created = append(r.fake.created, expectedFilenameOf(t, srv, r.imageID))
		requeueReconcile(t, srv, r)
		if rec := apiRequest(srv.handler, "POST", "/api/v1/jobs/"+r.imageID+"/dismiss", dismissBody, srv.session); rec.Code != 200 {
			t.Fatalf("dismiss: %d %s", rec.Code, rec.Body.String())
		}
		calls := r.fake.callCount()
		r.runNext(t, "RECONCILE")
		st := r.snapshot(t)
		if st.status != "UNRECOVERABLE" || st.mediaID != "" || st.googleCalls != calls {
			t.Fatalf("reconcile after dismissal must do nothing: %+v", st)
		}
	})

	t.Run("reconcile first, dismissal is rejected", func(t *testing.T) {
		srv := integrationServer(t)
		r := attachRecovery(t, srv, "NEEDS_REVIEW", false)
		r.setOriginal(t, makeTestPNG(t))
		r.fake.created = append(r.fake.created, expectedFilenameOf(t, srv, r.imageID))
		requeueReconcile(t, srv, r)
		r.runNext(t, "RECONCILE")
		before := r.snapshot(t)
		if rec := apiRequest(srv.handler, "POST", "/api/v1/jobs/"+r.imageID+"/dismiss", dismissBody, srv.session); rec.Code != 409 {
			t.Fatalf("dismiss after synced: expected 409, got %d", rec.Code)
		}
		if after := r.snapshot(t); after != before {
			t.Fatalf("dismissal after sync changed state: %+v", after)
		}
	})

	t.Run("dismissal commits while the reconcile awaits Google", func(t *testing.T) {
		srv := integrationServer(t)
		r := attachRecovery(t, srv, "NEEDS_REVIEW", false)
		path := r.setOriginal(t, makeTestPNG(t))
		r.fake.created = append(r.fake.created, expectedFilenameOf(t, srv, r.imageID))
		requeueReconcile(t, srv, r)
		dismissed := false
		r.fake.afterServe = func(req *http.Request) {
			if req.Method != http.MethodPost || req.URL.Path != "/v1/mediaItems:search" || dismissed {
				return
			}
			dismissed = true
			if rec := apiRequest(srv.handler, "POST", "/api/v1/jobs/"+r.imageID+"/dismiss", dismissBody, srv.session); rec.Code != 200 {
				t.Errorf("in-flight dismiss: %d %s", rec.Code, rec.Body.String())
			}
		}
		err := r.proc.ProcessEvent(r.ctx, r.outboxIDOf(t, "RECONCILE"))
		r.fake.afterServe = nil
		if err != nil {
			t.Fatalf("reconcile that lost to a dismissal must acknowledge the event, got %v", err)
		}
		st := r.snapshot(t)
		if st.status != "UNRECOVERABLE" || st.mediaID != "" || st.staging != "" || st.discards != 1 {
			t.Fatalf("reconcile must not restore the dismissed row: %+v", st)
		}
		if got := r.lastAttemptStatus(t); got != "ABANDONED" {
			t.Fatalf("lost reconcile must be recorded as ABANDONED, got %s", got)
		}
		if n := r.countOutbox(t, "RECONCILE"); n != 0 {
			t.Fatalf("terminal lost reconcile must delete its outbox row, RECONCILE rows=%d", n)
		}
		if n := r.countOutbox(t, "PROCESS"); n != 0 {
			t.Fatalf("lost reconcile must not schedule another upload, PROCESS rows=%d", n)
		}
		if _, _, _, creates := r.fake.counts(); creates != 0 {
			t.Fatalf("reconcile must never create media, batchCreate=%d", creates)
		}
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("original must wait for the DISCARD event: %v", err)
		}
	})
}

// A failed audit or outbox write rolls back the whole owner action.
func TestOwnerActionRollsBackOnAuditOrOutboxFailure(t *testing.T) {
	t.Run("audit insert fails", func(t *testing.T) {
		srv := integrationServer(t)
		r := attachRecovery(t, srv, "NEEDS_REVIEW", false)
		path := r.setOriginal(t, makeTestPNG(t))
		installRejectingTrigger(t, r, "rivosnap_test_audit", "AuditLog", `NEW.action = '`+dismissAudit+`'`)
		before := r.snapshot(t)
		rec := apiRequest(srv.handler, "POST", "/api/v1/jobs/"+r.imageID+"/dismiss", dismissBody, srv.session)
		if rec.Code != 500 {
			t.Fatalf("audit failure: expected 500, got %d %s", rec.Code, rec.Body.String())
		}
		if after := r.snapshot(t); after != before {
			t.Fatalf("audit failure must roll back: before %+v after %+v", before, after)
		}
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("rolled-back dismissal removed the original: %v", err)
		}
	})

	t.Run("DISCARD outbox insert fails", func(t *testing.T) {
		srv := integrationServer(t)
		r := attachRecovery(t, srv, "NEEDS_REVIEW", false)
		r.setOriginal(t, makeTestPNG(t))
		installRejectingTrigger(t, r, "rivosnap_test_outbox", "OutboxEvent", `NEW."eventType" = 'DISCARD'`)
		before := r.snapshot(t)
		rec := apiRequest(srv.handler, "POST", "/api/v1/jobs/"+r.imageID+"/dismiss", dismissBody, srv.session)
		if rec.Code != 500 {
			t.Fatalf("outbox failure: expected 500, got %d %s", rec.Code, rec.Body.String())
		}
		if after := r.snapshot(t); after != before {
			t.Fatalf("outbox failure must roll back: before %+v after %+v", before, after)
		}
	})
}

// Discarding the last expired ALBUM_REVIEW row must keep the review marker, or album repair
// counts zero parked rows, answers ALBUM_BUSY and the group stays blocked.
func TestExpiredDiscardKeepsAlbumReviewForRepair(t *testing.T) {
	srv := integrationServer(t)
	r := attachRecovery(t, srv, "FAILED", false)
	setSevenDayPolicy(t, r)
	r.setOriginal(t, makeTestPNG(t))
	if _, err := r.db.Pool.Exec(r.ctx, `UPDATE "Image" SET "errorCode" = 'ALBUM_REVIEW', "createdAt" = NOW() - INTERVAL '30 days' WHERE id = $1`, r.imageID); err != nil {
		t.Fatal(err)
	}
	if _, err := r.db.Pool.Exec(r.ctx, `UPDATE "LineGroup" SET "albumCreating" = true, "googleAlbumId" = NULL WHERE id = $1`, r.groupID); err != nil {
		t.Fatal(err)
	}
	if rec := apiRequest(srv.handler, "POST", "/api/v1/jobs/"+r.imageID+"/discard", discardBody, srv.session); rec.Code != 200 {
		t.Fatalf("expired discard: %d %s", rec.Code, rec.Body.String())
	}
	if st := r.row(t); st.status != "UNRECOVERABLE" || st.code != "ALBUM_REVIEW" {
		t.Fatalf("discard must keep ALBUM_REVIEW for repair, got %+v", st)
	}
	rec := apiRequest(srv.handler, "POST", "/api/v1/groups/"+r.groupID+"/resolve-album", `{"albumId":"","confirmation":"I checked Google Photos"}`, srv.session)
	if rec.Code != 200 {
		t.Fatalf("album repair after discarding the last review row: expected 200, got %d %s", rec.Code, rec.Body.String())
	}
	if album, creating := r.groupAlbum(t); creating || album != nil {
		t.Fatalf("repair must clear the album claim: album=%v albumCreating=%v", album, creating)
	}
}

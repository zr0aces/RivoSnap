import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  ChevronLeft,
  ChevronRight,
  X,
  Image as ImageIcon,
  RotateCcw,
} from "lucide-react";
import { Button } from "../../../packages/ui/button";
import {
  api,
  base,
  bytes,
  date,
  name,
  query,
  states,
  type Group,
  type Photo,
  type Settings,
} from "./data";
import { Title, useAction } from "./workspace";
import "./library-responsive.css";

function statusTone(status: string): string {
  if (status === "SYNCED") return "ok";
  if (status === "FAILED" || status === "UNRECOVERABLE") return "err";
  if (status === "NEEDS_REVIEW") return "warn";
  return "";
}

function formatDuration(ms?: number | null) {
  if (!ms || ms <= 0) return "VIDEO";
  const sec = Math.round(ms / 1000);
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

// The content route serves a staged original, or else the Google item recorded by media ID.
function hasMedia(p: Photo) {
  return p.hasStaging || Boolean(p.googleMediaItemId);
}

// Dismiss applies to any-age uncertain uploads only.
function canDismiss(p: Photo) {
  return p.uploadStatus === "NEEDS_REVIEW";
}

// Mirrors the server's expired-discard rule for stopped rows. Review rows use Dismiss instead.
function offerDiscard(p: Photo, failedDays: number | undefined) {
  return (
    p.hasStaging &&
    failedDays !== undefined &&
    ["FAILED", "UNRECOVERABLE"].includes(p.uploadStatus) &&
    Date.now() - Date.parse(p.createdAt) >= failedDays * 86400000
  );
}

function DownloadOriginal({
  id,
  filename,
  style,
}: {
  id: string;
  filename?: string;
  style?: CSSProperties;
}) {
  return (
    <a
      href={base + "/images/" + id + "/content"}
      download={filename ?? true}
      style={style}
    >
      Download original
    </a>
  );
}

function Lightbox({
  items,
  index,
  set,
  close,
}: {
  items: Photo[];
  index: number;
  set: (n: number) => void;
  close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);
  const p = items[index];
  return (
    <dialog
      className="viewer"
      ref={ref}
      onCancel={close}
      onKeyDown={(e) => {
        if (e.target instanceof HTMLVideoElement) return;
        if (e.key === "ArrowLeft") set(Math.max(0, index - 1));
        if (e.key === "ArrowRight") set(Math.min(items.length - 1, index + 1));
      }}
      aria-label="Image viewer"
    >
      <div className="viewerHead">
        <div className="viewerTitle">
          <b>{name({ ...p.group, lineGroupId: p.lineGroupId })}</b>
          <span className={"pill " + statusTone(p.uploadStatus)}>
            {p.uploadStatus}
          </span>
        </div>
        <div className="viewerControls">
          <Button
            variant="secondary"
            aria-label="Previous image"
            disabled={!index}
            onClick={() => set(index - 1)}
          >
            <ChevronLeft size={16} />
          </Button>
          <span className="mono" style={{ fontSize: "0.82rem" }}>
            {index + 1} / {items.length}
          </span>
          <Button
            variant="secondary"
            aria-label="Next image"
            disabled={index + 1 === items.length}
            onClick={() => set(index + 1)}
          >
            <ChevronRight size={16} />
          </Button>
          <Button variant="secondary" aria-label="Close viewer" onClick={close}>
            <X size={16} />
          </Button>
        </div>
      </div>
      {!hasMedia(p) ? (
        <div className="empty" style={{ margin: "24px 0" }}>
          <ImageIcon size={28} />
          <h2>Media unavailable</h2>
          <p>No staged original or Google Photos item is recorded.</p>
        </div>
      ) : p.mediaType === "VIDEO" ? (
        <video
          controls
          playsInline
          src={base + "/images/" + p.id + "/content"}
        />
      ) : (
        <img
          src={base + "/images/" + p.id + "/content"}
          alt={"Photo received " + date(p.lineEventTimestamp)}
        />
      )}
      <div className="viewerFoot">
        <p className="mono" style={{ margin: 0, fontSize: "0.78rem" }}>
          {date(p.lineEventTimestamp)} · {p.width} × {p.height} ·{" "}
          {bytes(p.fileSize ?? 0)} · {p.mimeType}
        </p>
        <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
          <span className="mono" style={{ fontSize: "0.74rem", opacity: 0.7 }}>
            ← → navigate · Esc close
          </span>
          {p.hasStaging && (
            <DownloadOriginal id={p.id} filename={p.expectedFilename} />
          )}
          {p.productUrl?.startsWith("https://photos.google.com/") && (
            <a href={p.productUrl} target="_blank" rel="noreferrer">
              Open in Google Photos ↗
            </a>
          )}
        </div>
      </div>
    </dialog>
  );
}

const pageSize = 36;

export function Library({ jobs = false }: { jobs?: boolean }) {
  const [sp, setParams] = useSearchParams(),
    [filtersOpen, setFiltersOpen] = useState(false),
    // The viewer follows the photo, not its position: a refresh can move the list under it.
    [selectedId, setSelectedId] = useState<string | null>(null),
    [confirmAction, setConfirmAction] = useState<{
      id: string;
      kind: "discard" | "dismiss";
    } | null>(null);
  const prefs = query<Settings>("/settings"),
    action = useAction(),
    groups = query<Group[]>("/groups"),
    q = query<{ items: Photo[]; total: number; page: number }>(
      (jobs ? "/jobs" : "/images") + "?" + sp,
    );
  const set = (k: string, v: string) => {
    const p = new URLSearchParams(sp);
    if (k !== "page") p.delete("page");
    if (v) p.set(k, v);
    else p.delete(k);
    setSelectedId(null);
    setParams(p);
  };
  const groupFilter = sp.get("group");
  const selectedGroup = groups.data?.find((g) => g.lineGroupId === groupFilter);
  const criteria = [
    groupFilter && (selectedGroup ? name(selectedGroup) : groupFilter),
    sp.get("status"),
    sp.get("from") && "From " + sp.get("from"),
    sp.get("to") && "Through " + sp.get("to"),
  ].filter(Boolean);
  const d = q.data;
  const failedDays = prefs.data?.failedDays;
  const index = d ? d.items.findIndex((p) => p.id === selectedId) : -1;
  // Once the list has loaded without the open photo, forget it, so a later refresh cannot reopen the viewer.
  useEffect(() => {
    if (d && selectedId && !d.items.some((p) => p.id === selectedId)) setSelectedId(null);
  }, [d, selectedId]);
  // A pending confirmation stays bound to its row and action. Drop it when the row
  // leaves the refreshed list or no longer qualifies, so it cannot be confirmed late.
  useEffect(() => {
    if (!confirmAction) return;
    const row = d?.items.find((p) => p.id === confirmAction.id);
    const eligible =
      row !== undefined &&
      (confirmAction.kind === "dismiss"
        ? canDismiss(row)
        : offerDiscard(row, failedDays));
    if (!eligible) setConfirmAction(null);
  }, [d, confirmAction, failedDays]);
  // The same filters, on the last page that exists.
  const lastPageParams = new URLSearchParams(sp);
  lastPageParams.set(
    "page",
    String(Math.max(1, Math.ceil((d?.total ?? 0) / pageSize))),
  );

  return (
    <>
      <Title
        k={jobs ? "OPERATIONS" : "PHOTO LIBRARY"}
        title={jobs ? "Upload queue" : "Gallery"}
        sub={
          jobs
            ? "Track processing, retry failed uploads and reconcile uncertain results."
            : "Photos received from your authorized LINE groups."
        }
      />
      <div className="filterContainer">
        <div className="filters">
          <Button
            type="button"
            variant="secondary"
            className="filterToggle"
            aria-controls="library-filter-fields"
            aria-expanded={filtersOpen}
            onClick={() => setFiltersOpen(!filtersOpen)}
          >
            Filters
          </Button>
          {criteria.length > 0 && (
            <span className="filterSummary">{criteria.join(" · ")}</span>
          )}
          <div
            className="filterFields"
            id="library-filter-fields"
            data-open={filtersOpen}
          >
            <label>
              Group
              <select
                value={sp.get("group") ?? ""}
                onChange={(e) => set("group", e.target.value)}
              >
                <option value="">All groups</option>
                {groups.data?.map((g) => (
                  <option key={g.id} value={g.lineGroupId}>
                    {name(g)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Status
              <select
                value={sp.get("status") ?? ""}
                onChange={(e) => set("status", e.target.value)}
              >
                <option value="">All states</option>
                {states
                  .filter((s) => !jobs || s !== "SYNCED")
                  .map((s) => (
                    <option key={s}>{s}</option>
                  ))}
              </select>
            </label>
            {["from", "to"].map((k) => (
              <label key={k}>
                {k === "from" ? "From" : "Through"}
                <input
                  type="date"
                  value={sp.get(k) ?? ""}
                  onChange={(e) => set(k, e.target.value)}
                />
              </label>
            ))}
          </div>
          {criteria.length > 0 && (
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setSelectedId(null);
                setParams({});
              }}
            >
              <RotateCcw size={14} />
              Reset
            </Button>
          )}
        </div>
      </div>
      <p role="status" aria-live="polite">
        {action.msg || q.error?.message}
      </p>
      {d && (
        <>
          <div className="row">
            <small>
              {d.total} {jobs ? "JOBS" : "IMAGES"}
            </small>
            <span className="mono" style={{ fontSize: "0.78rem" }}>
              Newest first
            </span>
          </div>
          {!d.total ? (
            <div className="empty">
              <ImageIcon size={28} />
              <h2>{jobs ? "Queue is clear" : "No images found"}</h2>
              <p>
                {jobs
                  ? "Unfinished uploads will appear here."
                  : "Try a different filter or send a new image to an enabled group."}
              </p>
            </div>
          ) : d.items.length === 0 ? (
            <div className="empty">
              <ImageIcon size={28} />
              <h2>Page {d.page} is past the end.</h2>
              <p>
                <Link to={"?" + lastPageParams.toString()}>Last page</Link> has the oldest
                matching items.
              </p>
            </div>
          ) : (
            <div className={jobs ? "queue" : "photos"}>
              {d.items.map((p, i) => {
                const groupName = name({
                  ...p.group,
                  lineGroupId: p.lineGroupId,
                });

                return jobs ? (
                  <article className="queueRow" key={p.id}>
                    {!hasMedia(p) ? (
                      <div
                        className="queueThumb"
                        role="img"
                        aria-label={"Media unavailable for " + groupName + " " + (p.expectedFilename || p.id)}
                        style={{
                          display: "grid",
                          placeItems: "center",
                          opacity: 0.6,
                        }}
                      >
                        <ImageIcon size={20} />
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setSelectedId(p.id)}
                        aria-label={"Preview " + groupName + " " + (p.expectedFilename || p.id)}
                        style={{
                          padding: 0,
                          border: 0,
                          background: "none",
                          cursor: "pointer",
                        }}
                      >
                        <img
                          className="queueThumb"
                          loading="lazy"
                          src={base + "/images/" + p.id + "/thumbnail?size=640"}
                          alt=""
                        />
                      </button>
                    )}
                    <div className="queueSummary" style={{ minWidth: 0 }}>
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 8,
                          flexWrap: "wrap",
                        }}
                      >
                        <span className={"pill " + statusTone(p.uploadStatus)}>
                          {p.uploadStatus}
                        </span>
                        <b>{groupName}</b>
                        <time className="mono">
                          {date(p.lineEventTimestamp)}
                        </time>
                      </div>
                      {(p.errorCode || p.lastError) && (
                        <p
                          className="queueIssue"
                          style={{ margin: "6px 0 0", fontSize: "0.86rem" }}
                        >
                          {p.errorCode && (
                            <span
                              className="mono"
                              style={{ marginRight: 6, fontWeight: 600 }}
                            >
                              [{p.errorCode}]
                            </span>
                          )}
                          {p.lastError}
                        </p>
                      )}
                      {p.uploadStatus === "NEEDS_REVIEW" && (
                        <p
                          className="mono"
                          style={{
                            margin: "4px 0 0",
                            fontSize: "0.78rem",
                            opacity: 0.8,
                          }}
                        >
                          {p.group.googleAlbumId
                            ? `Album ID: ${p.group.googleAlbumId}`
                            : "No album is currently mapped"}
                          {p.expectedFilename
                            ? ` · Expected file: ${p.expectedFilename}`
                            : ""}
                        </p>
                      )}
                    </div>
                    <div className="queueActions">
                      {["FAILED", "NEEDS_REVIEW"].includes(p.uploadStatus) && (
                        <Button
                          disabled={action.busy}
                          onClick={() =>
                            action.run(() =>
                              api("/jobs/" + p.id + "/retry", "POST"),
                            )
                          }
                        >
                          {p.uploadStatus === "NEEDS_REVIEW"
                            ? "Reconcile with Google"
                            : "Retry upload"}
                        </Button>
                      )}
                      {canDismiss(p) &&
                        (confirmAction?.id === p.id &&
                        confirmAction.kind === "dismiss" ? (
                          <div
                            style={{
                              display: "flex",
                              flexDirection: "column",
                              gap: 6,
                            }}
                          >
                            <small style={{ fontSize: "0.78rem" }}>
                              Stops future reconciliation, permanently discards
                              any staged original, and does not delete anything
                              from Google.
                            </small>
                            <div
                              style={{
                                display: "flex",
                                gap: 8,
                                flexWrap: "wrap",
                                alignItems: "center",
                              }}
                            >
                              {p.hasStaging && (
                                <DownloadOriginal
                                  id={p.id}
                                  filename={p.expectedFilename}
                                  style={{ fontSize: "0.84rem" }}
                                />
                              )}
                              <Button
                                variant="secondary"
                                className="danger"
                                disabled={action.busy}
                                onClick={() => {
                                  setConfirmAction(null);
                                  void action.run(() =>
                                    api("/jobs/" + p.id + "/dismiss", "POST", {
                                      confirmation: "Dismiss uncertain upload",
                                    }),
                                  );
                                }}
                              >
                                Confirm dismiss
                              </Button>
                              <Button
                                variant="ghost"
                                disabled={action.busy}
                                onClick={() => setConfirmAction(null)}
                              >
                                Cancel
                              </Button>
                            </div>
                          </div>
                        ) : (
                          <Button
                            variant="ghost"
                            disabled={action.busy}
                            onClick={() =>
                              setConfirmAction({ id: p.id, kind: "dismiss" })
                            }
                          >
                            Dismiss
                          </Button>
                        ))}
                      {offerDiscard(p, failedDays) &&
                        (confirmAction?.id === p.id &&
                        confirmAction.kind === "discard" ? (
                          <>
                            <Button
                              variant="secondary"
                              className="danger"
                              disabled={action.busy}
                              onClick={() => {
                                setConfirmAction(null);
                                void action.run(() =>
                                  api("/jobs/" + p.id + "/discard", "POST", {
                                    confirmation: "Discard staged original",
                                  }),
                                );
                              }}
                            >
                              Confirm discard
                            </Button>
                            <Button
                              variant="ghost"
                              disabled={action.busy}
                              onClick={() => setConfirmAction(null)}
                            >
                              Cancel
                            </Button>
                          </>
                        ) : (
                          <Button
                            variant="ghost"
                            disabled={action.busy}
                            onClick={() =>
                              setConfirmAction({ id: p.id, kind: "discard" })
                            }
                          >
                            Discard expired original
                          </Button>
                        ))}
                    </div>
                  </article>
                ) : (
                  <button
                    className="photo"
                    key={p.id}
                    onClick={() => setSelectedId(p.id)}
                  >
                    <img
                      loading="lazy"
                      src={base + "/images/" + p.id + "/thumbnail?size=640"}
                      alt={"Photo from " + groupName}
                    />
                    {p.mediaType === "VIDEO" && (
                      <span className="videoPip pill">
                        ▶ {formatDuration(p.durationMs)}
                      </span>
                    )}
                    {p.uploadStatus !== "SYNCED" && (
                      <span
                        className={
                          "photoPip pill " + statusTone(p.uploadStatus)
                        }
                      >
                        {p.uploadStatus}
                      </span>
                    )}
                    <div className="photoMeta">
                      <b>{groupName}</b>
                      {p.dayNumber != null && (
                        <span className="frameNo">#{String(p.dayNumber).padStart(3, "0")}</span>
                      )}
                    </div>
                    <time>{date(p.lineEventTimestamp)}</time>
                  </button>
                );
              })}
            </div>
          )}
          <footer>
            <Button
              variant="secondary"
              disabled={d.page <= 1}
              onClick={() => set("page", String(d.page - 1))}
            >
              Previous
            </Button>
            <span className="mono" style={{ fontSize: "0.84rem" }}>
              Page {d.page}
            </span>
            <Button
              variant="secondary"
              disabled={d.page * pageSize >= d.total}
              onClick={() => set("page", String(d.page + 1))}
            >
              Next
            </Button>
          </footer>
          {index >= 0 && d.items[index] && (
            <Lightbox
              items={d.items}
              index={index}
              set={(n) => setSelectedId(d.items[n]?.id ?? null)}
              close={() => setSelectedId(null)}
            />
          )}
        </>
      )}
    </>
  );
}

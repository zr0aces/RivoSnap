import { expect, test, type Page } from "@playwright/test";
import type { Photo } from "../apps/web/src/data";
import { mockApi, normal } from "./fixtures";

const dismissConfirmation = "Dismiss uncertain upload";

function row(id: string, over: Partial<Photo> = {}): Photo {
  return {
    ...normal.images[0],
    id,
    uploadStatus: "NEEDS_REVIEW",
    hasStaging: true,
    productUrl: null,
    googleMediaItemId: null,
    errorCode: null,
    lastError: "Upload needs review.",
    expectedFilename: `line-${id}.jpg`,
    group: { displayName: "Family", googleAlbumId: "album-family" },
    ...over,
  };
}

// The queue endpoint returns the rows the test currently holds on the "server".
async function serveQueue(page: Page, queue: { rows: Photo[] }) {
  let listRequests = 0;
  await page.route(/\/api\/v1\/jobs(\?|$)/, (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    listRequests += 1;
    return route.fulfill({
      json: { items: queue.rows, total: queue.rows.length, page: 1 },
    });
  });
  return { listRequests: () => listRequests };
}

type Post = { path: string; body: unknown; gallery: string | undefined };

// Records every owner action POST and answers it with the given response.
async function recordActions(
  page: Page,
  queue: { rows: Photo[] },
  answer: { status?: number; error?: string } = {},
) {
  const posts: Post[] = [];
  await page.route(/\/api\/v1\/jobs\/[^/]+\/(dismiss|discard|retry)$/, (route) => {
    const request = route.request();
    if (request.method() !== "POST") return route.fallback();
    const path = new URL(request.url()).pathname;
    posts.push({
      path,
      body: request.postDataJSON(),
      gallery: request.headers()["x-gallery-request"],
    });
    if (answer.status && answer.status !== 200)
      return route.fulfill({ status: answer.status, json: { error: answer.error } });
    // Paths look like /api/v1/jobs/<id>/<action>.
    const id = path.split("/")[4];
    if (path.endsWith("/dismiss")) queue.rows = queue.rows.filter((r) => r.id !== id);
    return route.fulfill({ json: { ok: true } });
  });
  return posts;
}

// Queue thumbnails are named by group and expected filename, so each row has a unique name.
function previewButton(page: Page, group: string, id: string) {
  return page.getByRole("button", { name: `Preview ${group} line-${id}.jpg`, exact: true });
}

function rowFor(page: Page, id: string) {
  return page.locator("article.queueRow").filter({ hasText: `Expected file: line-${id}.jpg` });
}

test("queue preview opens and closes from the keyboard", async ({ page }) => {
  const queue = { rows: [row("review-a")] };
  await mockApi(page, { ...normal, jobs: queue.rows });
  await serveQueue(page, queue);
  await page.goto("/jobs");
  await expect(page.getByRole("heading", { name: "Upload queue" })).toBeVisible();

  const trigger = previewButton(page, "Family", "review-a");
  await trigger.focus();
  await trigger.press("Enter");
  await expect(page.getByRole("dialog", { name: "Image viewer" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test("rows without any recorded media show an accessible unavailable state", async ({ page }) => {
  const queue = {
    rows: [
      row("staged-a"),
      row("gone-b", { hasStaging: false, group: { displayName: "Lost", googleAlbumId: null } }),
      row("remote-c", {
        hasStaging: false,
        googleMediaItemId: "item-9",
        group: { displayName: "Trips", googleAlbumId: null },
      }),
    ],
  };
  await mockApi(page, { ...normal, jobs: queue.rows });
  await serveQueue(page, queue);
  await page.goto("/jobs");

  await expect(page.getByRole("img", { name: "Media unavailable for Lost line-gone-b.jpg", exact: true })).toBeVisible();
  // Google-recorded media is served by media ID, so it stays previewable.
  await expect(previewButton(page, "Trips", "remote-c")).toBeVisible();
  await expect(previewButton(page, "Lost", "gone-b")).toHaveCount(0);

  await previewButton(page, "Family", "staged-a").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("img", { name: /Photo received/ })).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("heading", { name: "Media unavailable" })).toBeVisible();
  await expect(page.getByRole("dialog").locator("img")).toHaveCount(0);
  await page.keyboard.press("Escape");
});

test("staged originals download under their expected filename", async ({ page }) => {
  const queue = { rows: [row("review-a")] };
  await mockApi(page, { ...normal, jobs: queue.rows });
  await serveQueue(page, queue);
  await page.goto("/jobs");
  await previewButton(page, "Family", "review-a").click();

  const download = page.getByRole("link", { name: "Download original" });
  await expect(download).toHaveAttribute("href", /\/api\/v1\/images\/review-a\/content$/);
  await expect(download).toHaveAttribute("download", "line-review-a.jpg");
});

test("cancelling a dismissal sends no request", async ({ page }) => {
  const queue = { rows: [row("review-a")] };
  await mockApi(page, { ...normal, jobs: queue.rows });
  const posts = await recordActions(page, queue);
  await serveQueue(page, queue);
  await page.goto("/jobs");

  await rowFor(page, "review-a").getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(page.getByText("Stops future reconciliation")).toBeVisible();
  await expect(page.getByRole("link", { name: "Download original" })).toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("button", { name: "Confirm dismiss" })).toHaveCount(0);
  expect(posts).toHaveLength(0);
});

test("confirmed dismissal posts the exact confirmation and refreshes the queue", async ({ page }) => {
  const queue = { rows: [row("review-a"), row("review-b", { group: { displayName: "Trips", googleAlbumId: null } })] };
  await mockApi(page, { ...normal, jobs: queue.rows });
  const posts = await recordActions(page, queue);
  const list = await serveQueue(page, queue);
  await page.goto("/jobs");
  await expect(page.getByText("2 JOBS")).toBeVisible();
  const before = list.listRequests();

  await rowFor(page, "review-a").getByRole("button", { name: "Dismiss", exact: true }).click();
  await page.getByRole("button", { name: "Confirm dismiss" }).click();

  await expect(page.getByText("1 JOBS")).toBeVisible();
  await expect(rowFor(page, "review-a")).toHaveCount(0);
  await expect(rowFor(page, "review-b")).toHaveCount(1);
  expect(list.listRequests()).toBeGreaterThan(before);
  expect(posts).toEqual([
    {
      path: "/api/v1/jobs/review-a/dismiss",
      body: { confirmation: dismissConfirmation },
      gallery: "1",
    },
  ]);
});

test("a confirmation clears when its row loses eligibility on refresh", async ({ page }) => {
  const queue = { rows: [row("review-a"), row("review-b", { group: { displayName: "Trips", googleAlbumId: null } })] };
  await mockApi(page, { ...normal, jobs: queue.rows });
  const posts = await recordActions(page, queue);
  await serveQueue(page, queue);
  await page.goto("/jobs");

  await rowFor(page, "review-a").getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(page.getByRole("button", { name: "Confirm dismiss" })).toBeVisible();

  // The server syncs row A while the owner acts on row B; the refresh that follows drops A's confirmation.
  queue.rows = queue.rows.map((r) =>
    r.id === "review-a" ? { ...r, uploadStatus: "SYNCED", hasStaging: false, googleMediaItemId: "item-1" } : r,
  );
  await rowFor(page, "review-b").getByRole("button", { name: "Reconcile with Google" }).click();

  await expect(page.getByRole("button", { name: "Confirm dismiss" })).toHaveCount(0);
  await expect(rowFor(page, "review-a").getByRole("button", { name: "Dismiss", exact: true })).toHaveCount(0);
  expect(posts.map((p) => p.path)).toEqual(["/api/v1/jobs/review-b/retry"]);
});

test("a confirmation clears when its row leaves the refreshed list", async ({ page }) => {
  const queue = { rows: [row("review-a"), row("review-b", { group: { displayName: "Trips", googleAlbumId: null } })] };
  await mockApi(page, { ...normal, jobs: queue.rows });
  const posts = await recordActions(page, queue);
  await serveQueue(page, queue);
  await page.goto("/jobs");

  await rowFor(page, "review-a").getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(page.getByRole("button", { name: "Confirm dismiss" })).toBeVisible();

  queue.rows = queue.rows.filter((r) => r.id !== "review-a");
  await rowFor(page, "review-b").getByRole("button", { name: "Reconcile with Google" }).click();

  await expect(rowFor(page, "review-a")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Confirm dismiss" })).toHaveCount(0);
  expect(posts.map((p) => p.path)).toEqual(["/api/v1/jobs/review-b/retry"]);
});

test("a rejected dismissal surfaces the server message and keeps the row", async ({ page }) => {
  const queue = { rows: [row("review-a")] };
  await mockApi(page, { ...normal, jobs: queue.rows });
  const posts = await recordActions(page, queue, {
    status: 409,
    error: "This upload changed before the action was applied. Refresh the queue and try again.",
  });
  await serveQueue(page, queue);
  await page.goto("/jobs");

  await rowFor(page, "review-a").getByRole("button", { name: "Dismiss", exact: true }).click();
  await page.getByRole("button", { name: "Confirm dismiss" }).click();

  await expect(page.getByRole("status")).toContainText("This upload changed before the action was applied.");
  await expect(rowFor(page, "review-a")).toHaveCount(1);
  expect(posts).toHaveLength(1);
});

test("dismissing the last attention item clears the nav badge and dashboard banner while stopped row stays muted", async ({
  page,
}) => {
  const queue = {
    rows: [
      row("review-a"),
      row("expired-unrec", {
        uploadStatus: "UNRECOVERABLE",
        hasStaging: true,
        createdAt: "2020-01-01T00:00:00Z",
        lastError: "Expired staged unrecoverable.",
      }),
    ],
  };
  await mockApi(page, { ...normal, jobs: queue.rows });
  await serveQueue(page, queue);
  await page.route("**/api/v1/dashboard/stats", (route) => {
    // shortcut: skips the server's discard-deadline check because every fixture row is past it
    // (2020 createdAt); TestDashboardStatsCounts covers the real rule.
    const attention = queue.rows.filter(
      (r) =>
        r.uploadStatus === "NEEDS_REVIEW" ||
        r.uploadStatus === "FAILED" ||
        (r.uploadStatus === "UNRECOVERABLE" && r.hasStaging),
    ).length;
    const stopped = queue.rows.length - attention;
    return route.fulfill({
      json: {
        ...normal.stats,
        failed: queue.rows.length,
        attention,
        stopped,
        pending: 1,
        warnings: 0,
        diskPressure: false,
      },
    });
  });
  await page.route(/\/api\/v1\/jobs\/[^/]+\/(dismiss|discard)$/, (route) => {
    const path = new URL(route.request().url()).pathname;
    const id = path.split("/")[4];
    queue.rows = queue.rows.map((r) =>
      r.id === id
        ? {
            ...r,
            uploadStatus: "UNRECOVERABLE",
            hasStaging: false,
            lastError: path.endsWith("/dismiss")
              ? "Owner dismissed uncertain upload."
              : "Owner discarded the expired staged original.",
          }
        : r,
    );
    return route.fulfill({ json: { ok: true } });
  });

  await page.goto("/");
  await expect(page.getByRole("alert")).toContainText("2 items need attention.");
  await expect(page.locator(".navBadge")).toHaveText("2");
  await expect(page.locator(".navBadgeLabel")).toHaveText("2 need attention");
  await expect(page.getByRole("link", { name: /Upload queue.*2 need attention/ })).toBeVisible();

  await page.getByRole("link", { name: "Review queue →" }).click();
  await expect(page).toHaveURL(/\/jobs$/);

  // Staged UNRECOVERABLE past its deadline is actionable (attention) and offers discard.
  const expiredRow = page.locator("article.queueRow").filter({ hasText: "Expired staged unrecoverable." });
  await expect(expiredRow).not.toHaveClass(/\bstopped\b/);
  await expect(expiredRow.locator(".pill")).toHaveText("UNRECOVERABLE");
  await expiredRow.getByRole("button", { name: "Discard expired original" }).click();
  await expiredRow.getByRole("button", { name: "Confirm discard" }).click();

  await expect(page.locator(".navBadge")).toHaveText("1");
  await expect(page.locator(".navBadgeLabel")).toHaveText("1 needs attention");

  // Dismiss the last review item: it stays in the list as a muted Stopped row without actions.
  const reviewRow = page.locator("article.queueRow").filter({ hasText: "Upload needs review." });
  await reviewRow.getByRole("button", { name: "Dismiss", exact: true }).click();
  await reviewRow.getByRole("button", { name: "Confirm dismiss" }).click();

  await expect(page.locator(".navBadge")).toHaveCount(0);
  const stoppedRows = page.locator("article.queueRow.stopped");
  await expect(stoppedRows).toHaveCount(2);
  for (const r of await stoppedRows.all()) {
    await expect(r.locator(".pill")).toHaveText("Stopped");
    await expect(r.locator(".queueActions button")).toHaveCount(0);
  }

  // Returning to Dashboard shows no alert banner and reports "In progress" + "2 stopped".
  await page.getByRole("link", { name: "Dashboard" }).click();
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  const stagingCard = page.locator(".railNode").nth(1);
  await expect(stagingCard).toContainText("In progress");
  await expect(stagingCard).toContainText("2 stopped");
});

test("desktop badge caps at 99+ with exact screen-reader count, singular text, and hides for pending-only queue", async ({
  page,
}) => {
  await mockApi(page, normal);
  let stats = { ...normal.stats, failed: 142, attention: 140, stopped: 2, pending: 3 };
  await page.route("**/api/v1/dashboard/stats", (route) => route.fulfill({ json: stats }));

  await page.goto("/");
  const badge = page.locator(".navBadge");
  await expect(badge).toHaveText("99+");
  await expect(page.locator(".navBadgeLabel")).toHaveText("140 need attention");
  await expect(badge).toHaveAttribute("aria-hidden", "true");

  stats = { ...normal.stats, failed: 3, attention: 1, stopped: 2, pending: 3, warnings: 0 };
  await page.reload();
  await expect(page.getByRole("alert")).toHaveText(/1 item needs attention\./);
  await expect(page.locator(".railNode").nth(1)).toContainText("1 needs attention · 2 stopped");
  await expect(page.locator(".navBadgeLabel")).toHaveText("1 needs attention");

  stats = { ...normal.stats, failed: 2, attention: 0, stopped: 2, pending: 3, warnings: 0 };
  await page.reload();
  await expect(page.locator(".navBadge")).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

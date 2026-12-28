(() => {
  "use strict";

  const TABS = ["articles", "runs", "sources", "d1-usage"];
  const TAB_LABELS = { articles: "Articles", runs: "Runs", sources: "Sources", "d1-usage": "D1 Usage" };
  const d1 = { days: "7", metric: "rows_read", day: "", daily: new Map(), queries: new Map(),
    loading: new Set(), errors: new Map(), lastRefresh: new Map() };
  const RUN_KINDS = ["publisher", "gdelt"];
  const SORTS = [
    ["published_desc", "Published Date: Newest to Oldest"],
    ["published_asc", "Published Date: Oldest to Newest"],
    ["approved_desc", "Approved Date: Newest to Oldest"],
    ["approved_asc", "Approved Date: Oldest to Newest"],
    ["discovered_desc", "Discovered Date: Newest to Oldest"],
    ["updated_desc", "Recently Updated"],
  ];
  const STATUS_LABELS = { approved: "Approved", pending: "Pending", rejected: "Rejected", hidden: "Hidden" };
  const POSSIBLE_DUPLICATE_REASON_LABELS = {
    same_source_exact_title_same_published_at: "Same source, exact publisher title and publication time",
  };
  const BLUESKY_REASON_LABELS = {
    auto_approved: "Automatically approved",
    pending_approved: "Approved from Pending",
    rejected_repost: "Approved from Rejected",
    unhidden_repost: "Approved from Hidden",
    manual_post: "Manual post",
    manual_repost: "Manual repost",
  };
  const STATUS_ACTIONS = {
    pending: [["approved", "Approve", "approve"], ["rejected", "Reject", "reject"]],
    approved: [["hidden", "Hide", "hide"], ["rejected", "Reject", "reject"]],
    rejected: [["approved", "Approve", "approve"]],
    hidden: [["approved", "Approve", "unhide"], ["rejected", "Reject", "reject"]],
  };
  const MAX_BATCH_SELECTION = 50;
  const MAX_IMAGE_REPAIR_BATCH = 32;
  const BLUESKY_TEMPLATE_LIMIT = 120;
  const BLUESKY_POST_LIMIT = 300;
  const BLUESKY_PLACEHOLDERS = ["{publisher}", "{publisher_mention}"];
  const FACEBOOK_PLACEHOLDERS = ["{publisher}"];
  const SOCIAL_DESTINATIONS = ["bluesky", "facebook", "threads"];
  const SOCIAL_LABELS = { bluesky: "Bluesky", facebook: "Facebook", threads: "Threads" };
  let bulkEligibilitySequence = 0;
  let articleDetailSequence = 0;
  const articleDetailCache = new Map();
  let articleRefreshSequence = 0;
  let sourceRefreshSequence = 0;

  const state = {
    root: null,
    apiBase: "/api",
    tab: "articles",
    loaded: new Set(),
    selectors: { publications: [], authors: [] },
    articles: [],
    articleRows: [],
    groupSyndicated: null,
    memberPages: new Map(),
    articleCursor: null,
    articleHasMore: false,
    filters: { status: new Set(["pending"]), source: new Set(), author: new Set(), hasImage: "", titleState: new Set(), q: "", sort: "published_desc" },
    selectedArticleIds: new Set(),
    expandedArticleIds: new Set(),
    titleMessages: new Map(),
    aiUsage: null,
    aiUsageUnavailable: false,
    batchMessage: "",
    imageRepairPreview: null,
    sourcesVisibility: "non_blocked",
    sourcesFeedback: "",
    sourcesRows: [],
    sourceDomainRows: [],
    sourceAuthorRules: [],
    sourcesOffset: 0,
    sourceDomainsOffset: 0,
    runsKind: "publisher",
    publisherRuns: { rows: null, error: "", loading: false },
    gdeltRuns: { rows: null, error: "", loading: false },
    imageDiagnostics: { rows: null, error: "", loading: false },
  };

  // Presentation-only: keep a hyphenated term together unless CSS must wrap it.
  // Do not change stored titles, edit fields, search, or accessible article labels.
  function displayTitleWrapping(value) {
    return String(value).replace(/([\p{L}\p{N}])([-\u2010])(?=[\p{L}\p{N}])/gu, "$1$2\u2060");
  }

  function esc(value) {
    return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function formatUtcDateTime(value, includeUtcSuffix = true) {
    if (!value) return "—";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "—";
    const formatted = new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "2-digit", year: "numeric",
      hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" }).format(date).replace(",", "");
    return includeUtcSuffix ? `${formatted} UTC` : formatted;
  }

  function isDateOnly(value) {
    return /^\d{4}-\d{2}-\d{2}$/.test(String(value || ""));
  }

  function formatPublishedDateTime(value, includeUtcSuffix = true) {
    if (isDateOnly(value)) return formatPublicationDate(value) || "—";
    return formatUtcDateTime(value, includeUtcSuffix);
  }

  function publicationAttributionLabel(article) {
    if (article.publisher_name_manual === 1 || article.publisher_attribution_source === "operator_confirmed") {
      return "operator-confirmed";
    }
    if (article.publisher_attribution_source === "public_article_metadata") return "verified from public article metadata";
    if (article.publisher_attribution_source === "configured_source") return "configured source hint, not verified from this article";
    if (article.publisher_attribution_source === "unavailable") return "public article attribution unavailable";
    return "attribution evidence not recorded";
  }

  function formatPublicationDate(value) {
    const match = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})(?:T|$)/);
    if (!match || Number.isNaN(Date.parse(value))) return "";
    const date = new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00Z`);
    if (Number.isNaN(date.getTime()) || date.getUTCFullYear() !== Number(match[1])
      || date.getUTCMonth() + 1 !== Number(match[2]) || date.getUTCDate() !== Number(match[3])) return "";
    return `${match[3]}/${match[2]}/${match[1]}`;
  }

  function formatUtcDateTimeInput(value) {
    if (!value) return "";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(0, 16);
  }

  function publicationDateInputs(value) {
    if (!value) return { date: "", time: "" };
    if (isDateOnly(value)) return { date: String(value), time: "" };
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return { date: "", time: "" };
    const iso = parsed.toISOString();
    return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
  }

  function duration(start, finish) {
    const startMs = Date.parse(start || "");
    const finishMs = Date.parse(finish || "");
    if (!Number.isFinite(startMs) || !Number.isFinite(finishMs) || finishMs < startMs) return "—";
    const seconds = Math.round((finishMs - startMs) / 1000);
    return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  }

  function idempotencyKey(prefix = "media") {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
  }

  function retryableIdempotencyKey(element, operation, fingerprint) {
    const prior = element?.dataset?.idempotencyState;
    if (prior) {
      try {
        const state = JSON.parse(prior);
        if (state.operation === operation && state.fingerprint === fingerprint && state.key) return state.key;
      } catch (_error) { /* Replace stale local state with a fresh operation key. */ }
    }
    const key = idempotencyKey(operation);
    if (element?.dataset) element.dataset.idempotencyState = JSON.stringify({ operation, fingerprint, key });
    return key;
  }

  function clearRetryableIdempotencyKey(element) {
    if (element?.dataset) delete element.dataset.idempotencyState;
  }

  function apiUrl(path, params) {
    const url = `${state.apiBase}/media/${String(path).replace(/^\/+/, "")}`;
    const query = params instanceof URLSearchParams ? params.toString() : "";
    return query ? `${url}?${query}` : url;
  }

  function articleImageUrl(article) {
    const id = Number(article?.id);
    const version = String(article?.admin_preview_image_version || article?.updated_at || "").trim();
    if (!Number.isInteger(id) || id < 1 || !version) return null;
    return apiUrl(`articles/${id}/image`, new URLSearchParams({ v: version }));
  }

  async function request(path, options = {}) {
    const headers = new Headers(options.headers || {});
    if (options.body !== undefined) headers.set("Content-Type", "application/json");
    if (options.idempotencyKey || options.idempotent) {
      headers.set("Idempotency-Key", options.idempotencyKey || idempotencyKey(options.idempotent));
    }
    if (options.revision !== undefined) headers.set("If-Match", String(options.revision));
    let response;
    try {
      response = await fetch(apiUrl(path, options.params), { method: options.method || "GET", headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body) });
    } catch (_error) {
      throw new Error("Media admin unavailable.");
    }
    const contentType = String(response.headers.get("Content-Type") || "");
    const payload = contentType.includes("json") ? await response.json().catch(() => null) : null;
    if (!response.ok) {
      const error = new Error(payload?.admission_hold ? `${admissionReason(payload.admission_hold)}. Recheck publisher availability.` : String(payload?.error?.message || payload?.error || payload?.message || `Media request failed (${response.status})`));
      error.payload = payload;
      error.retry = payload?.retry;
      throw error;
    }
    return payload;
  }

  async function binaryRequest(path, options) {
    const headers = new Headers(options.headers || {});
    if (options.idempotencyKey || options.idempotent) {
      headers.set("Idempotency-Key", options.idempotencyKey || idempotencyKey(options.idempotent));
    }
    if (options.revision !== undefined) headers.set("If-Match", String(options.revision));
    let response;
    try {
      response = await fetch(apiUrl(path), { method: options.method, headers, body: options.body });
    } catch (_error) { throw new Error("Media admin unavailable."); }
    const contentType = String(response.headers.get("Content-Type") || "");
    const payload = contentType.includes("json") ? await response.json().catch(() => null) : null;
    if (!response.ok) {
      throw new Error(String(payload?.error?.message || payload?.error || payload?.message ||
        `Media request failed (${response.status})`));
    }
    return payload;
  }

  async function imagePreviewRequest(path, body) {
    let response;
    try {
      response = await fetch(apiUrl(path), { method: "POST", cache: "no-store", credentials: "same-origin",
        headers: { "Content-Type": "application/json", "Accept": "image/*, application/json" },
        body: JSON.stringify(body) });
    } catch (_error) { throw new Error("Media admin unavailable."); }
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      const error = new Error(String(payload?.error?.message || payload?.error || "Image validation failed."));
      error.payload = payload;
      throw error;
    }
    const contentType = String(response.headers.get("Content-Type") || "").split(";", 1)[0].trim().toLowerCase();
    if (!new Set(["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif", "image/bmp", "image/tiff"]).has(contentType)) {
      throw new Error("Media returned a non-image response. Recheck eligibility and try again.");
    }
    const validation = response.headers.get("X-Media-Image-Validation");
    if (validation !== "retrieved_and_validated") {
      throw new Error("Media did not confirm successful image validation.");
    }
    const rawRevision = response.headers.get("X-Media-Article-Revision");
    if (rawRevision === null || !/^(?:0|[1-9]\d*)$/.test(rawRevision.trim())) {
      throw new Error("Media did not return an article revision. Reopen the detail and try again.");
    }
    const revision = Number(rawRevision);
    if (!Number.isSafeInteger(revision) || revision < 0) {
      throw new Error("Media did not return a safe article revision. Reopen the detail and try again.");
    }
    const blob = await response.blob();
    if (blob.size < 1 || blob.type && blob.type.split(";", 1)[0].toLowerCase() !== contentType) {
      throw new Error("Media returned empty or inconsistent image bytes.");
    }
    return { blob, revision,
      host: String(response.headers.get("X-Media-Image-Validated-Host") || ""),
      validation };
  }

  async function decodeRemotePreview(objectUrl) {
    const image = new Image();
    image.src = objectUrl;
    if (typeof image.decode === "function") await image.decode();
    else await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error("The browser could not decode the validated image."));
    });
  }

  function articleImageState(article) {
    if (!article.image_selection && article.selected_image_type) article = { ...article, image_selection: { type: article.selected_image_type } };
    if (article.image_selection?.type === "domain_blocked") return ["unavailable", "Image delivery is blocked by the current domain policy"];
    if (article.image_selection?.type === "identity_invalidated") return ["unavailable", "Image rights require revalidation for the current publisher identity"];
    if (article.image_selection?.type === "protected_clear") {
      return ["unavailable", "Operator cleared and protected"];
    }
    if (article.image_selection?.type === "publisher_upload") {
      return article.admin_preview_image_path ? ["retained", "Selected retained image eligible"]
        : ["unavailable", "Selected copy is not eligible for delivery"];
    }
    if (article.image_selection?.type === "independent_upload") {
      return article.admin_preview_image_path ? ["retained", "Independent image eligible"]
        : ["unavailable", "Independent image is restricted"];
    }
    if (article.legacy_image_domain_blocked) return ["unavailable", "Publisher image is blocked by the current domain policy"];
    if (article.admission_hold || article.source_retired_at) return ["unavailable", "Image delivery is restricted by publisher admission or retirement"];
    if (article.image_policy === "local_copy_permitted" &&
        article.source_image_policy === "local_copy_permitted") {
      return article.local_image?.exists || article.local_image_exists
        ? article.admin_preview_image_path ? ["retained", "Retained local copy eligible"] : ["unavailable", "Retained copy is restricted"]
        : ["unavailable", article.og_image_url ? "Retained image bytes missing" : "Publisher image URL missing"];
    }
    if (article.image_policy === "remote_preview" &&
        article.source_image_policy === "remote_preview" && article.og_image_url) {
      return article.admin_preview_image_path ? ["remote", "Publisher remote preview eligible"] : ["unavailable", "Publisher preview is restricted"];
    }
    if (article.admin_preview_image_path) return ["remote", "Permitted source presentation image"];
    return ["unavailable", article.image_policy === "remote_preview" && article.source_image_policy === "remote_preview"
      ? "Publisher image URL missing" : "Image delivery is restricted by policy"];
  }

  function message(text, kind = "") {
    return `<div class="media-message${kind ? ` media-message--${kind}` : ""}" role="status">${esc(text)}</div>`;
  }

  function metadataReason(code) {
    const reasons = {
      metadata_complete_or_unchanged: "Publisher metadata matches the saved values.",
      metadata_identity_conflict: "Publisher metadata identifies a different article in part of the response. Review the fields Media could verify independently.",
      metadata_identity_unusable: "Media could not verify some publisher URL declarations. Only independently supported fields are shown.",
      metadata_identity_slash_verified: "The publisher’s trailing-slash URL was verified as the same article.",
      preview_image_metadata_missing: "The bounded publisher response did not supply an image URL.",
      optional_image_deferred: "Publisher image enrichment is deferred. Verified metadata is shown where available. Add missing fields or use Reload metadata after saving.",
      use_article_image_editor: "Use the article Image editor to select or clear the image with current provenance and rights.",
      identity_revalidation_required: "The article or publisher identity changed. Revalidate the image and rights before use.",
      independent_image_origin_reference_required: "Enter a source and licence reference.",
      publisher_image_origin_reference_required: "Enter the asset URL or describe its origin.",
      invalid_preview_image_url: "The image address is not a plain public HTTPS URL that Media can use.",
      withdrawn_image_host_rule: "An earlier image host check, since withdrawn, refused this image. Retry the image check.",
      fallback_image_unverified: "The article declared no share image, and Media could not verify that the page image belongs to it.",
      preview_image_article_unverified: "Media could not verify that the page and its share image belong to this article.",
      preview_image_domain_blocked: "The publisher image is on a blocked domain.",
      preview_image_metadata_ambiguous: "The exact article has conflicting listing image candidates. No image was selected.",
      publisher_restriction_deferred: "Image recovery is deferred by the publisher’s admission restriction.",
      future_publication_date_deferred: "Image recovery is deferred until the publisher’s future publication date is eligible.",
      listing_unavailable: "The publisher listing could not be checked. Try again after its retry window.",
      listing_domain_blocked: "The publisher listing host is blocked.",
      listing_image_domain_blocked: "The publisher listing image is on a blocked domain.",
      blocked_image_domain: "The image host or its publisher origin is blocked.",
      manual_remote_image_not_permitted: "Manual remote image selection is not available for this source.",
      publisher_image_is_article_url: "Choose an image file URL rather than the publisher article URL.",
      image_upstream_timeout: "The image host did not respond before the preview limit.",
      image_upstream_failed: "The image host could not provide the image. Try again later.",
      publisher_http_429: "The publisher or image host is rate limiting requests. Try again after its retry window.",
      image_upstream_redirect: "The image host redirected to an address that Media cannot safely follow.",
      image_upstream_missing_body: "The image host returned an empty response.",
      redirect_loop: "The publisher redirected in a loop.",
      redirect_limit: "The publisher exceeded the redirect limit.",
      invalid_redirect_location: "The publisher returned an unusable redirect.",
      insecure_redirect: "The publisher redirected to an insecure address.",
      unexpected_automatic_redirect: "The publisher returned an unexpected redirect.",
      article_head_recovery_redirect: "The publisher redirected again when Media retried the article page.",
      listing_redirect_rejected: "The publisher listing redirected to an address that Media cannot use.",
      news_index_redirect_rejected: "The publisher news index redirected to an address that Media cannot use.",
      invalid_image_content_type: "The selected URL did not return an image content type.",
      invalid_image_bytes: "The selected URL returned bytes that do not match a supported image.",
      image_too_large: "The selected image exceeds the bounded preview size.",
      publisher_image_not_manually_protected: "This image already uses automatic selection.",
      metadata_work_in_progress: "Image recovery is already running for this article. Try again when it finishes.",
      invalid_local_copy_publisher_image_url: "Use a plain public HTTPS image URL.",
      publisher_restriction: "The publisher marked this article as restricted. Recheck publisher availability if access changes.",
      metadata_image_policy_not_permitted: "Metadata retrieval needs matching remote-preview or local-copy permissions. Check the source and article image policies.",
      article_head_not_permitted: "This publisher’s policy restricts article-page metadata retrieval.",
      article_head_timeout: "The publisher metadata request timed out. Try reloading later.",
      article_head_fetch_failed: "Media could not reach the publisher. Try reloading later.",
      article_head_read_failed: "Media could not finish reading the publisher response. Try reloading later.",
      article_head_missing_body: "The publisher returned an empty article page.",
      article_head_access_challenge: "The publisher asked for a browser or access check, so Media could not read the article page.",
      invalid_article_head_url: "The article address cannot be used for a metadata request.",
      metadata_unavailable: "The publisher metadata could not be read. Try reloading later.",
      metadata_work_retry_exhausted: "Media stopped after repeated failed image checks. Retry the image check.",
      article_head_not_html: "The publisher response was not HTML.",
      article_head_incomplete: "The publisher response ended before usable presentation metadata was found.",
      article_head_too_large: "Media reached the publisher metadata byte limit.",
      article_head_redirect_not_permitted: "The publisher redirected to a destination outside the permitted HTTPS metadata route.",
      article_head_redirect_limit: "The publisher exceeded the redirect limit.",
      metadata_rss_article_not_found: "The exact article was absent from the publisher’s current configured RSS window.",
      metadata_rss_unavailable: "The publisher’s configured RSS could not be read. Try reloading later.",
      guardian_article_not_in_current_rss_window: "The exact Guardian article was absent from the current configured RSS window.",
      guardian_rss_image_missing: "The exact Guardian article was found, but its RSS entries supplied no permitted image.",
      guardian_rss_image_ambiguous: "The Guardian feeds supplied equally ranked, conflicting image URLs. The saved image was left in place.",
      guardian_rss_recovery_incomplete: "Some configured Guardian feeds were unavailable. Try reloading later for a complete check.",
      guardian_rss_preview_unavailable: "Guardian RSS could not be checked. Check the configured routes or try again later.",
      guardian_route_config_mismatch: "The configured Guardian feeds do not match this article’s feed, so its image could not be checked.",
      guardian_image_refresh_blocked: "The Guardian source and article both require remote-preview permission for RSS recovery.",
      guardian_image_refresh_stale_proposal: "The Guardian RSS image or route changed. Reload metadata to review the current proposal.",
      guardian_image_refresh_stale_current_image: "The saved Guardian image changed. Reopen the detail and reload metadata.",
      metadata_proposal_changed: "The publisher values changed since preview. Reload metadata to review the current proposal.",
      metadata_image_proposal_changed: "The publisher image URL changed since preview. Reload metadata to review it again.",
      publisher_image_manually_protected: "The operator’s image selection or clear is protected from metadata reload and repair.",
      publisher_retry_cooldown: "A publisher cooldown is active. Try again after the reported retry time.",
      local_copy_not_permitted: "Record local-copy permission on both the source and the article before retaining an image.",
      image_policy_blocked: "An independent image cannot be selected while either image policy is blocked.",
      manual_image_not_permitted: "Manual image upload is not available for this publisher.",
      independent_image_rights_basis_required: "Enter the independent image rights basis.",
      independent_image_origin_required: "Choose whether the independent image is owned or licensed.",
      independent_image_credit_required: "Enter the credit or attribution required by the grant.",
      independent_image_credit_decision_required: "Choose Yes or No for the attribution requirement.",
      stale_image_version: "This preview version is obsolete. Refresh the article to view the current image.",
      public_image_attribution_unavailable: "Public website delivery is unavailable when the grant requires attribution.",
      invalid_image_content_type: "The image is not a JPEG, PNG or WebP file.",
      image_signature_mismatch: "The file contents do not match its declared JPEG, PNG or WebP type.",
      image_too_large: "The image exceeds the 5 MiB maximum.",
      local_copy_image_identity_missing: "Reload metadata or confirm a publisher image URL before uploading a retained copy.",
      article_revision_changed: "The article changed. Reopen its detail and review the current values.",
    };
    if (!code) return "";
    if (Object.hasOwn(reasons, code)) return reasons[code];
    const status = /^(?:article_head|publisher)_http_(\d{3})$/.exec(code);
    if (status) return `The publisher returned HTTP ${status[1]} for the article or feed request.`;
    const listingStatus = /^listing_http_(\d{3})$/.exec(code);
    if (listingStatus) return `The publisher listing returned HTTP ${listingStatus[1]}.`;
    const imageStatus = /^image_upstream_http_(\d{3})$/.exec(code);
    if (imageStatus) return `The publisher image host returned HTTP ${imageStatus[1]}.`;
    return String(code);
  }

  /** Why an article has no image, where its status label does not already explain it. */
  function imageFailureHtml(article) {
    const permitted = article.image_policy === article.source_image_policy &&
      ["remote_preview", "local_copy_permitted"].includes(article.image_policy);
    // An older Media API omits image_failure; null means that no reason was recorded.
    if (article.image_failure === undefined || article.admin_preview_image_path || !permitted ||
        article.image_selection || article.selected_image_type || article.legacy_image_domain_blocked ||
        article.admission_hold || article.source_retired_at) return "";
    const failure = article.image_failure;
    const text = failure
      ? `${metadataReason(failure.code)}${failure.checked_at ? ` Checked ${formatUtcDateTime(failure.checked_at)}.` : ""}`
      : "No reason was recorded.";
    return `<span class="media-subtext">${esc(text)}</span>`;
  }

  function manualImageErrorText(error) {
    const diagnostic = error?.payload?.image_validation;
    const code = diagnostic?.code || error?.message;
    const host = diagnostic?.rejected_host || diagnostic?.request_host;
    const retryAt = error?.payload?.retry?.not_before || error?.retry?.not_before;
    return `${metadataReason(code)}${host ? ` Host: ${host}.` : ""}${retryAt ? ` Retry after ${formatUtcDateTime(retryAt)}.` : ""}`;
  }

  function metadataDiagnostics(data) {
    const metadata = data.metadata || {};
    const retryAt = data.metadata_retry?.not_before || metadata.retry?.notBefore || metadata.retry?.not_before;
    return [
      metadataReason(data.metadata_error || metadata.image_error || data.reason),
      metadataReason(metadata.identity_diagnostic),
      data.publisher_image_protected ? metadataReason("publisher_image_manually_protected") : "",
      metadata.partial_failure ? "Only part of the publisher response could be read." : "",
      metadata.published_at_conflict ? "The publisher supplied conflicting publication dates." : "",
      retryAt ? `Retry after ${formatUtcDateTime(retryAt)}.` : "",
    ].filter(Boolean).map(text => message(text)).join("");
  }

  function metadataErrorText(error) {
    const retryAt = error?.retry?.not_before || error?.payload?.retry?.not_before;
    return `${metadataReason(error?.message)}${retryAt ? ` Retry after ${formatUtcDateTime(retryAt)}.` : ""}`;
  }

  function possibleDuplicateReasonLabel(reason) {
    return POSSIBLE_DUPLICATE_REASON_LABELS[reason] || "Strong same-article evidence";
  }

  function graphemeCount(value) {
    const text = String(value ?? "");
    return [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)].length;
  }

  function literalTemplate(value) {
    return BLUESKY_PLACEHOLDERS.reduce((text, placeholder) => text.split(placeholder).join(""), String(value ?? ""));
  }

  function unknownPlaceholders(value) {
    return [...String(value ?? "").matchAll(/\{[^{}]+\}/g)].map(match => match[0]).filter(token => !BLUESKY_PLACEHOLDERS.includes(token));
  }

  function renderBlueskyExample(template) {
    const messageText = String(template ?? "")
      .split("{publisher}").join("Example Publisher")
      .split("{publisher_mention}").join("@example.bsky.social");
    return `Example original publisher headline for an air-quality article\n${messageText}`;
  }

  function renderFacebookExample(template) {
    const messageText = String(template ?? "").split("{publisher}").join("Example Publisher");
    return `Example original publisher headline\n${messageText}`;
  }

  function setView(html) {
    const view = state.root?.querySelector("[data-media-view]");
    if (view) view.innerHTML = html;
  }

  function setTab(tab) {
    if (!TABS.includes(tab)) return;
    state.tab = tab;
    state.root.querySelectorAll("[data-media-tab]").forEach(button => {
      const active = button.dataset.mediaTab === tab;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-selected", active ? "true" : "false");
    });
    if (tab === "articles") void renderArticles(false);
    if (tab === "runs") void renderRuns(true);
    if (tab === "d1-usage") {
      renderD1Usage();
      if (!d1.daily.has(d1DailyKey())) void loadD1Usage(false);
    }
    if (tab === "sources") {
      state.sourcesVisibility = "non_blocked";
      state.sourcesFeedback = "";
      void renderSources();
    }
  }

  function checkedFilter(group, value) {
    return state.filters[group].has(value) ? " checked" : "";
  }

  function articleParams(cursor = null) {
    const params = new URLSearchParams({ limit: "20", sort: state.filters.sort });
    state.filters.status.forEach(value => params.append("status", value));
    state.filters.source.forEach(value => params.append("source", value));
    state.filters.author.forEach(value => params.append("author", value));
    state.filters.titleState.forEach(value => params.append("title_state", value));
    if (state.filters.hasImage) params.set("has_image", state.filters.hasImage);
    if (state.filters.q) params.set("q", state.filters.q);
    if (groupSyndicated()) params.set("group_syndicated", "1");
    if (cursor) params.set("cursor", cursor);
    return params;
  }

  async function ensureSelectors() {
    if (state.selectors.publications.length || state.selectors.authors.length) return;
    const data = await request("articles/selectors");
    state.selectors = { publications: data.publications || [], authors: data.authors || [] };
  }

  function filterPanel() {
    const status = ["pending", "approved", "rejected", "hidden"].map(value =>
      `<label><input type="checkbox" data-filter="status" value="${value}"${checkedFilter("status", value)}> ${STATUS_LABELS[value]}</label>`).join("");
    const publications = state.selectors.publications.map(source =>
      `<label><input type="checkbox" data-filter="source" value="${esc(source.source_key)}"${checkedFilter("source", source.source_key)}> ${esc(source.name)}</label>`).join("");
    const authors = state.selectors.authors.map(author =>
      `<label data-author-option="${esc(String(author).toLowerCase())}"><input type="checkbox" data-filter="author" value="${esc(author)}"${checkedFilter("author", author)}> ${esc(author)}</label>`).join("");
    const titleStates = [["original", "Original"], ["publisher", "Publisher"], ["human", "Human"], ["ai", "AI Accepted"], ["pending_ai", "AI Pending"], ["rejected_ai", "AI Rejected"]]
      .map(([value, label]) => `<label><input type="checkbox" data-filter="titleState" value="${value}"${checkedFilter("titleState", value)}> ${label}</label>`).join("");
    const open = window.matchMedia("(min-width: 641px)").matches ? " open" : "";
    return `<details class="media-filter-disclosure" data-filter-disclosure${open}><summary class="media-filter-disclosure__summary">Filters</summary><div class="media-filter-panel" aria-label="Article filters">
      <fieldset class="media-filter-group"><legend>Has image</legend><div class="media-filter-options">
        <label><input type="radio" name="media-has-image" data-filter-radio="hasImage" value=""${!state.filters.hasImage ? " checked" : ""}> Any</label>
        <label><input type="radio" name="media-has-image" data-filter-radio="hasImage" value="yes"${state.filters.hasImage === "yes" ? " checked" : ""}> Yes</label>
        <label><input type="radio" name="media-has-image" data-filter-radio="hasImage" value="no"${state.filters.hasImage === "no" ? " checked" : ""}> No</label>
      </div></fieldset>
      <fieldset class="media-filter-group"><legend>Title Status</legend><div class="media-filter-options">${titleStates}</div></fieldset>
      <fieldset class="media-filter-group media-filter-group--publication"><legend>Publication</legend>${filterScroll("publications", publications || "No publications")}</fieldset>
      <fieldset class="media-filter-group"><legend>Author</legend><label class="media-field"><input data-author-search type="search" placeholder="Find author"></label>${filterScroll("authors", authors || "No authors")}</fieldset>
      <fieldset class="media-filter-group"><legend>Article Status</legend><div class="media-filter-options">${status}</div></fieldset>
    </div></details><div class="media-active-filters" data-active-filters>${esc(activeFilterSummary())}</div>`;
  }

  function filterScroll(name, options) {
    const label = name === "publications" ? "publications" : "authors";
    return `<div class="media-filter-scroll" data-filter-scroll>
      <div class="media-filter-scroll__fade media-filter-scroll__fade--top" data-scroll-fade="up" aria-hidden="true" hidden></div>
      <button type="button" class="media-filter-scroll__indicator media-filter-scroll__indicator--top" data-scroll-direction="up" aria-label="Scroll ${label} up" hidden><span aria-hidden="true">▲</span></button>
      <div class="media-filter-options media-filter-scroll__viewport" data-filter-scroll-viewport tabindex="0">${options}</div>
      <div class="media-filter-scroll__fade media-filter-scroll__fade--bottom" data-scroll-fade="down" aria-hidden="true" hidden></div>
      <button type="button" class="media-filter-scroll__indicator media-filter-scroll__indicator--bottom" data-scroll-direction="down" aria-label="Scroll ${label} down" hidden><span aria-hidden="true">▼</span></button>
    </div>`;
  }

  function updateFilterScroll(scroll) {
    const viewport = scroll.querySelector("[data-filter-scroll-viewport]");
    if (!viewport) return;
    const tolerance = 2;
    const canScroll = viewport.scrollHeight > viewport.clientHeight + tolerance;
    const top = scroll.querySelector('[data-scroll-direction="up"]');
    const bottom = scroll.querySelector('[data-scroll-direction="down"]');
    const topHidden = !canScroll || viewport.scrollTop <= tolerance;
    const bottomHidden = !canScroll || viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - tolerance;
    if (top) top.hidden = topHidden;
    if (bottom) bottom.hidden = bottomHidden;
    const topFade = scroll.querySelector('[data-scroll-fade="up"]');
    const bottomFade = scroll.querySelector('[data-scroll-fade="down"]');
    if (topFade) topFade.hidden = topHidden;
    if (bottomFade) bottomFade.hidden = bottomHidden;
  }

  function updateFilterScrolls() {
    state.root.querySelectorAll("[data-filter-scroll]").forEach(updateFilterScroll);
  }

  function bindFilterScrolls() {
    state.root.querySelectorAll("[data-filter-scroll]").forEach(scroll => {
      const viewport = scroll.querySelector("[data-filter-scroll-viewport]");
      if (!viewport) return;
      viewport.addEventListener("scroll", () => updateFilterScroll(scroll), { passive: true });
      scroll.querySelectorAll("[data-scroll-direction]").forEach(button => button.addEventListener("click", () => {
        viewport.scrollBy({ top: (button.dataset.scrollDirection === "up" ? -1 : 1) * viewport.clientHeight, behavior: "smooth" });
      }));
      updateFilterScroll(scroll);
    });
    state.root.querySelector("[data-filter-disclosure]")?.addEventListener("toggle", event => {
      if (event.currentTarget.open) requestAnimationFrame(updateFilterScrolls);
    });
    requestAnimationFrame(updateFilterScrolls);
  }

  function activeFilterSummary() {
    const parts = [];
    if (state.filters.status.size) parts.push(`Article Status: ${[...state.filters.status].map(v => STATUS_LABELS[v]).join(", ")}`);
    if (state.filters.source.size) parts.push(`${state.filters.source.size} publication filter${state.filters.source.size === 1 ? "" : "s"}`);
    if (state.filters.author.size) parts.push(`${state.filters.author.size} author filter${state.filters.author.size === 1 ? "" : "s"}`);
    if (state.filters.hasImage) parts.push(`Image: ${state.filters.hasImage}`);
    if (state.filters.titleState.size) parts.push(`${state.filters.titleState.size} Title Status filter${state.filters.titleState.size === 1 ? "" : "s"}`);
    if (state.filters.q) parts.push(`Search: “${state.filters.q}”`);
    return parts.length ? `Active filters · ${parts.join(" · ")}` : "No active filters";
  }

  function availableStatusActions(article) {
    return (STATUS_ACTIONS[article.status] || []).filter(([target]) =>
      target !== "approved" || (article.can_approve ?? !article.admission_hold));
  }

  function statusOptions(article) {
    const { status } = article;
    return [`<option value="${status}">${STATUS_LABELS[status]}</option>`]
      .concat(availableStatusActions(article).map(([target, label, action]) =>
        `<option value="${target}" data-action="${action}">${label}</option>`)).join("");
  }

  function statusActionForTarget(status, target) {
    return (STATUS_ACTIONS[status] || []).find(([next]) => next === target)?.[2] || null;
  }

  function selectedArticles() {
    return state.articles.filter(article => state.selectedArticleIds.has(String(article.id)));
  }

  function pruneArticleSelectionToLoadedRows() {
    const loadedIds = new Set(state.articles.map(article => String(article.id)));
    state.selectedArticleIds = new Set([...state.selectedArticleIds].filter(id => loadedIds.has(id)));
  }

  function bulkStatusTargetEligible(article, target) {
    if (target === "approved" && article.status !== "approved" &&
        !(article.can_approve ?? !article.admission_hold)) return false;
    return article.status === target || Boolean(statusActionForTarget(article.status, target));
  }

  function bulkStatusOptions(selected = selectedArticles()) {
    const targets = ["approved", "rejected", "hidden"].filter(target => selected.every(article =>
      bulkStatusTargetEligible(article, target)));
    return `<option value="">Choose status…</option>${targets.map(target =>
      `<option value="${target}">${STATUS_LABELS[target]}</option>`).join("")}`;
  }

  const IMAGE_REPAIR_STATE_LABELS = {
    eligible: "Eligible to queue",
    queued: "Queued · recovery not yet confirmed",
    already_pending: "Already pending",
    recovered: "Recovered",
    unavailable: "Unavailable",
  };
  const IMAGE_REPAIR_REASON_LABELS = {
    article_not_found: "Article no longer exists.",
    article_status_not_eligible: "Only Pending or Approved articles can be repaired.",
    source_retired: "This publisher source is retired.",
    source_not_active: "This publisher source is not active for metadata acquisition.",
    publisher_metadata_not_permitted: "Publisher policy does not permit this metadata route.",
    private_article_route: "The private Substack inbox link cannot be retrieved for automatic recovery.",
    image_policy_not_permitted: "Article and publisher image policies do not permit image recovery.",
    image_protected: "The image is protected by an operator selection or clear.",
    image_already_present: "An image is already selected.",
    publisher_admission_required: "Publisher admission is closed or unresolved.",
    publisher_domain_blocked: "The article domain is currently blocked.",
    work_in_progress: "A repair lease or reconciliation is already active.",
    work_already_pending: "Repair work is already pending.",
    date_already_present_or_protected: "The publication date is present or protected.",
    image_already_present_or_protected: "The image is present or protected.",
    work_not_repairable: "Existing work is not in a safe terminal state for explicit repair.",
    eligibility_changed: "Eligibility changed before the queue request was applied.",
  };

  function imageRepairPanelHtml() {
    const preview = state.imageRepairPreview;
    if (!preview) {
      const selectedCount = selectedArticles().length;
      return selectedCount > MAX_IMAGE_REPAIR_BATCH
        ? `<p class="media-message media-message--error">${selectedCount} articles are selected. Image repair accepts at most ${MAX_IMAGE_REPAIR_BATCH} selected articles per batch.</p>`
        : '<p class="media-subtext">Image only · current selected rows only · maximum 32 per batch.</p>';
    }
    if (preview.phase === "loading") return '<p class="media-subtext">Checking selected articles for image-only repair eligibility…</p>';
    if (preview.phase === "queueing") return '<p class="media-subtext">Queueing the eligible selected articles…</p>';
    const entries = Array.isArray(preview.rows) ? preview.rows : [];
    const eligible = entries.filter(row => row.state === "eligible").length;
    const excluded = entries.length - eligible;
    const counts = Object.fromEntries(["queued", "already_pending", "recovered", "unavailable"].map(status =>
      [status, entries.filter(row => row.state === status).length]));
    const articleById = new Map(state.articles.map(article => [Number(article.id), article]));
    const rows = entries.map(row => {
      const article = articleById.get(Number(row.id));
      const title = article ? (article.display_title || article.title) : `Article ${row.id}`;
      const stateLabel = IMAGE_REPAIR_STATE_LABELS[row.state] || "Unavailable";
      const reason = row.reason ? IMAGE_REPAIR_REASON_LABELS[row.reason] || "The Media Admin API excluded this article." : "";
      return `<li><strong>#${esc(row.id)} · ${esc(title)}</strong> · ${esc(stateLabel)}${reason ? ` — ${esc(reason)}` : ""}</li>`;
    }).join("");
    const resultSummary = preview.phase === "queued"
      ? `<p><strong>Queue results:</strong> ${counts.queued} queued · ${counts.already_pending} already pending · ${counts.recovered} recovered · ${counts.unavailable} unavailable.</p><p class="media-subtext">Queue acceptance does not confirm image recovery. Check the refreshed image state and diagnostics.</p>`
      : `<p><strong>Image-only scope:</strong> ${entries.length} selected · ${eligible} eligible · ${excluded} excluded.</p>`;
    const queueButton = preview.phase === "ready" && eligible > 0
      ? `<button type="button" class="media-button media-button--primary" data-queue-image-repair>Queue ${eligible} image-only repair${eligible === 1 ? "" : "s"}</button>` : "";
    return `<div class="media-message" role="status"><strong>Bulk image repair</strong>${resultSummary}${preview.error ? message(preview.error, "error") : ""}<ul>${rows || `<li>${esc(preview.error || "No selected articles were returned by Media Admin.")}</li>`}</ul>${queueButton}</div>`;
  }

  function statusControl(article) {
    return `<div class="media-status-control" data-status-control data-id="${article.id}" data-current="${article.status}">
      <select aria-label="Article Status for ${esc(article.title)}">${statusOptions(article)}</select>
      <span class="media-save-state" title="Saved/current" aria-label="Saved/current">💾</span>
    </div>`;
  }

  function titleStatus(article) {
    if (article.display_title_origin === "human" && article.display_title) return ["human", "Human"];
    if (article.display_title_origin === "ai" && article.display_title) return ["ai", "AI Accepted"];
    if (article.ai_title_suggestion_state === "pending") return ["pending_ai", "AI Pending"];
    if (article.ai_title_suggestion_state === "rejected") return ["rejected_ai", "AI Rejected"];
    if (article.display_title_origin === "publisher" && article.display_title) return ["publisher", "Publisher"];
    return ["original", "Original"];
  }

  function aiSuggestionLabel(article) {
    const states = { pending: "Pending", accepted: "Accepted", rejected: "Rejected" };
    const state = states[article.ai_title_suggestion_state];
    return article.ai_title_suggestion && state ? `AI suggestion · ${state}` : "AI suggestion";
  }

  function articleSortControl() {
    return `<label class="media-field media-article-sort"><span>Sort</span><select data-article-sort>${SORTS.map(([value, label]) => `<option value="${value}"${state.filters.sort === value ? " selected" : ""}>${label}</option>`).join("")}</select></label>`;
  }

  function aiUsageHtml() {
    if (state.aiUsageUnavailable) {
      return `<details class="media-ai-usage"><summary>AI Usage</summary>${message("AI Usage unavailable", "error")}</details>`;
    }
    const day = state.aiUsage?.usage_days?.[0] || {};
    const entries = [[day.calculated_neurons_used, "Calculated neurons used today"], [day.media_daily_neuron_budget, "Media daily neuron budget"], [day.media_budget_remaining, "Media budget remaining"], [day.configured_cloudflare_free_allocation_neurons, "Configured Cloudflare free allowance"], [day.estimated_cloudflare_free_neurons_remaining, "Estimated Cloudflare allowance remaining"], [day.ai_requests, "Request count"], [day.ai_titles_attempted, "Titles attempted"], [day.titles_generated_successfully, "Titles generated"], [day.prompt_tokens, "Input tokens"], [day.completion_tokens, "Output tokens"], [day.outstanding_reserved_neurons, "Outstanding reserved neurons"]];
    return `<details class="media-ai-usage" data-ai-usage><summary>AI Usage</summary><p>Media’s local budget is enforced here; Cloudflare allowance values are estimates, not billing authority.</p><div class="media-stats">${entries.map(([value, label]) => `<div class="media-stat"><strong>${esc(value ?? 0)}</strong><span>${esc(label)}</span></div>`).join("")}</div></details>`;
  }

  function titleEditorHtml(article) {
    const pendingActions = article.ai_title_suggestion_state === "pending"
      ? `<button class="media-button media-button--primary" data-ai-action="accept-ai">Accept AI title</button><button class="media-button" data-ai-action="reject-ai">Reject AI / use original</button>` : "";
    const published = formatPublicationDate(article.published_at);
    const sourceRow = `${esc(article.publisher)}<span data-ai-preview-date>${published ? ` · ${esc(published)}` : ""}</span>`;
    const currentTitle = article.display_title || article.title;
    const provenance = article.ai_title_generated_at
      ? `Generated ${esc(formatUtcDateTime(article.ai_title_generated_at))}${article.ai_title_model ? ` · ${esc(article.ai_title_model)}` : ""}${article.ai_title_prompt_version ? ` · ${esc(article.ai_title_prompt_version)}` : ""}`
      : "No AI title has been generated.";
    const generateLabel = article.ai_title_suggestion ? "Refresh AI title" : "Generate AI title";
    const imageUrl = articleImageUrl(article);
    const image = article.admin_preview_image_path && imageUrl
      ? `<img class="media-site-preview__image" loading="lazy" src="${esc(imageUrl)}" alt="" data-ai-preview-image>` : "";
    const savedMessage = state.titleMessages.get(String(article.id));
    const homepageSourceRow = `${esc(article.publisher)}<span data-homepage-preview-date>${published ? ` · ${esc(published)}` : ""}</span>`;
    const externalLinkIcon = `<svg class="media-homepage-mobile-preview__icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 5h5v5M19 5l-9 9M18 13v5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    return `<div class="media-review" data-ai-id="${article.id}" data-article-revision="${article.revision}" data-publisher-title="${esc(JSON.stringify(article.title))}" data-ai-published="${published ? "true" : "false"}">
      <div class="media-review__layout">
        <div class="media-preview-stack">
          <div class="media-site-preview-wrap"><div class="media-site-preview" aria-label="Website image article card preview">
            <span class="media-site-preview__fallback">No permitted preview</span>${image}
            <div class="media-site-preview__gradient" aria-hidden="true"></div>
            <div class="media-site-preview__overlay">
              <div class="media-site-preview__source-row">${sourceRow}</div>
              <div class="media-site-preview__title" data-ai-preview-title>${esc(displayTitleWrapping(currentTitle))}</div>
            </div>
          </div></div>
          <div class="media-homepage-mobile-preview-wrap">
            <div class="media-homepage-mobile-preview__label">Homepage mobile · 360px</div>
            <div class="media-homepage-mobile-preview" aria-label="Homepage non-image article card at a 360 pixel viewport">
              <div class="media-homepage-mobile-preview__container"><div class="media-homepage-mobile-preview__card">
                ${externalLinkIcon}<p class="media-homepage-mobile-preview__source">${homepageSourceRow}</p>
                <h5 class="media-homepage-mobile-preview__headline"><span data-ai-preview-title>${esc(displayTitleWrapping(currentTitle))}</span></h5>
              </div></div>
            </div>
          </div>
        </div>
        <div class="media-review__controls">
          <span class="media-subtext">${provenance}</span>
          <div class="media-review__titles">
            <div class="media-review__title"><span>Publisher original</span>${esc(article.title)}</div>
            <div class="media-review__title"><span>Current display title</span>${esc(currentTitle)}</div>
            <div class="media-review__title"><span>Title origin / status</span>${esc(article.display_title_origin || "original")} · ${esc(titleStatus(article)[1])}</div>
            <div class="media-review__title"><span>${esc(aiSuggestionLabel(article))}</span>${esc(article.ai_title_suggestion || "—")}</div>
          </div>
          <div class="media-actions"><button class="media-button" data-ai-action="generate">${generateLabel}</button>${pendingActions}</div>
          <form class="media-inline-form">
            <label class="media-field media-field--grow"><span>Human display title</span><input data-ai-edit value="${esc(article.display_title || "")}" maxlength="500"></label>
            <button type="submit" class="media-button" data-ai-action="edit">Save human title</button>
            ${article.display_title ? `<button type="button" class="media-button" data-ai-action="clear">Clear display title</button>` : ""}
          </form>
          <p class="media-subtext">Use the publisher's headline to correct an extraction error.</p>
          <form class="media-inline-form">
            <label class="media-field media-field--grow"><span>Original title</span><input type="text" data-original-title value="${esc(article.title)}" maxlength="1000" required></label>
            <button type="submit" class="media-button" data-ai-action="save-original">Save original title</button>
          </form>
          <div data-ai-message aria-live="polite">${savedMessage ? message(savedMessage.text, savedMessage.kind) : ""}</div>
        </div>
      </div>
    </div>`;
  }

  function reviewEvidenceHtml(article) {
    const evidence = article.relevance_evidence;
    if (article.status !== "pending" || evidence?.classification !== "ambiguous") return "";
    const labels = { verified: "Verified article text", partial: "Partial excerpt",
      queued: "Checking", not_checked: "Not checked", not_permitted: "Article text not permitted" };
    let label = labels[evidence.status] || "Unavailable";
    let counts = "";
    if (evidence.status === "verified" || evidence.status === "partial") {
      const terms = ["Air", "Quality", "Pollution", "Health"];
      if (terms.every(term => Number.isSafeInteger(evidence[term.toLowerCase()]) && evidence[term.toLowerCase()] >= 0)) {
        counts = " · " + terms.map(term => `${term} ${evidence[term.toLowerCase()]}`).join(" · ");
      } else {
        label = "Unavailable";
      }
    }
    return `<span class="media-subtext">${esc(label)}${counts}</span>`;
  }

  const ADMISSION_RESULTS = {
    password_required: "Publisher currently requires a password",
    protected_headline: "Publisher still reports a protected article",
    provider_headline: "A provider reported a protected headline",
    future_publication: "Awaiting publisher publication date",
    retrieval_failed: "Unable to retrieve publisher information",
    identity_unverified: "Unable to verify publisher article identity",
    public_content_unverified: "Unable to verify that article content is publicly accessible",
    headline_unverified: "Unable to verify the current publisher headline",
    publication_date_conflict: "Publisher publication dates conflict",
    publication_date_unverified: "Unable to verify the publisher publication date",
    source_ineligible: "Publisher recheck unavailable under the current source policy",
    concurrent_change: "Article or source changed during the recheck",
    failed: "Publisher recheck could not complete",
    released: "Publisher restriction cleared",
  };

  function admissionReason(hold) {
    const latest = ADMISSION_RESULTS[hold?.last_result];
    if (latest) return latest;
    if (hold?.reasons?.includes("publisher_restriction")) {
      const history = hold.restriction_evidence === "password_required"
        ? "Previously password-protected" : "Previous publisher restriction evidence";
      return hold.last_checked_at ? `${history}. Latest recheck could not verify public access`
        : `${history}. Public access still needs verification`;
    }
    return hold?.reasons?.includes("future_publication") ? ADMISSION_RESULTS.future_publication
      : "Publisher verification required";
  }

  function admissionHoldHtml(hold, notice = "") {
    if (!hold) return "";
    const approvedAnomaly = hold.outcome === "approved_anomaly";
    const manualAvailable = hold.manual_recheck_available ?? !approvedAnomaly;
    const next = hold.automatic_retries_exhausted ? `Automatic rechecks exhausted.${manualAvailable ? " Manual recheck available" : ""}`
      : hold.next_recheck_at ? `Next recheck ${formatUtcDateTime(hold.next_recheck_at)}`
      : "No automatic recheck scheduled";
    const historical = {
      password_required: "Password requirement previously confirmed",
      publisher_headline: "Protected headline previously reported by the publisher",
      provider_headline: "Protected headline previously reported by a provider",
    }[hold.restriction_evidence];
    const publication = hold.reasons?.includes("future_publication") && hold.last_result !== "future_publication"
      && hold.published_at ? ` Publisher publication date on hold: ${formatPublishedDateTime(hold.published_at)}.` : "";
    return `<section><h4>${approvedAnomaly ? "Publisher admission anomaly" : "Publisher admission hold"}</h4>
      <p>${esc(admissionReason(hold))}. ${esc(next)}.${hold.last_checked_at
        ? ` Last checked ${esc(formatUtcDateTime(hold.last_checked_at))}.` : ""}${esc(publication)}</p>
      ${historical ? `<p class="media-subtext">${esc(historical)}.</p>` : ""}
      ${approvedAnomaly ? '<p>Review this approved article.</p>' : ""}
      ${manualAvailable ? '<button type="button" class="media-button" data-admission-recheck>Recheck publisher</button>' : ""}
      <div data-admission-message aria-live="polite">${notice ? message(notice) : ""}</div></section>`;
  }

  function admissionRecheckNotice(data) {
    if (data.recheck?.status === "skipped") {
      const skipped = {
        cooldown: "Publisher recheck skipped. Wait five minutes after the last check before trying again.",
        in_progress: "A publisher recheck is already in progress.",
        already_released: "Publisher restriction is already cleared.",
        concurrent_change: "Article or source changed before the recheck result could be saved.",
        not_available: "Manual publisher recheck is unavailable.",
      };
      return skipped[data.recheck.result] || "Publisher recheck skipped.";
    }
    if (data.released) return `${ADMISSION_RESULTS.released}.`;
    if (data.recheck?.result === "released") return "Publisher admission state changed after the recheck.";
    return data.recheck?.status === "checked" ? `${ADMISSION_RESULTS[data.recheck.result] || admissionReason(data.admission_hold)}.`
      : "Publisher admission status refreshed.";
  }

  function bindAdmissionRecheck(container, hold, refreshed) {
    const button = container.querySelector("[data-admission-recheck]");
    if (!button) return;
    button.addEventListener("click", async () => {
      const output = container.querySelector("[data-admission-message]");
      button.disabled = true;
      output.innerHTML = message("Checking publisher evidence…");
      try {
        const data = await request(`articles/admission/${hold.canonical_url_hash}/recheck`, { method: "POST" });
        await refreshed(admissionRecheckNotice(data), data);
      } catch (error) {
        output.innerHTML = message(error.message, "error");
      } finally {
        button.disabled = false;
      }
    });
  }

  function showDeferredLookup(result, hold, submittedUrl, notice) {
    result.innerHTML = admissionHoldHtml(hold, notice);
    bindAdmissionRecheck(result, hold, async (updatedNotice, data) => {
      if (data.admission_hold) showDeferredLookup(result, data.admission_hold, submittedUrl, updatedNotice);
      else await lookupUrl(submittedUrl, updatedNotice);
    });
  }

  function articleRow(article, memberGroup = null) {
    const title = article.display_title || article.title;
    const [titleState, titleLabel] = titleStatus(article);
    const isExpanded = state.expandedArticleIds.has(String(article.id));
    const imageUrl = articleImageUrl(article);
    const thumb = article.admin_preview_image_path && imageUrl
      ? `<img class="media-thumb" loading="lazy" src="${esc(imageUrl)}" alt="" data-media-thumb>`
      : `<span class="media-thumb-fallback">No image</span>`;
    const imageState = articleImageState(article);
    const possibleDuplicate = Number(article.possible_duplicate_active) === 1
      ? `<span class="media-possible-duplicate">Possible duplicate</span><span class="media-subtext">${esc(possibleDuplicateReasonLabel(article.possible_duplicate_reason_code))}</span>`
      : "";
    const memberActions = memberGroup === null ? "" : `
      <a href="${esc(article.canonical_url)}" target="_blank" rel="noopener noreferrer">Publisher article</a>
      ${article.syndication_different_reporting ? '<span class="media-subtext">Reviewed as different reporting · excluded from group rejection</span>' :
        `<button class="media-button" data-keep-member="${memberGroup}">Keep this article</button>`}`;
    return `<tr data-article-id="${article.id}"><td class="media-select-cell"><input type="checkbox" data-select-article aria-label="Select ${esc(title)}"${state.selectedArticleIds.has(String(article.id)) ? " checked" : ""}></td><td>${thumb}<span class="media-image-state media-image-state--${esc(imageState[0])}">${esc(imageState[1])}</span>${imageFailureHtml(article)}</td>
      <td class="media-title-cell"><button type="button" class="media-title-button" data-open-article>${esc(displayTitleWrapping(title))}</button>${memberActions}${reviewEvidenceHtml(article)}${article.display_title ? `<span class="media-subtext">Original: ${esc(article.title)}</span>` : ""}${possibleDuplicate}${article.admission_hold
        ? `<span class="media-subtext">${article.admission_hold.outcome === "approved_anomaly" ? "Review" : "Hold"} · ${esc(admissionReason(article.admission_hold))}</span>`
        : ""}</td>
      <td>${esc(article.publisher)}</td><td>${esc(article.author || "—")}</td>
      <td>${esc(formatPublishedDateTime(article.published_at, false))}</td><td>${esc(formatUtcDateTime(article.approved_at, false))}</td>
      <td><span class="media-title-status media-title-status--${esc(titleState)}">${esc(titleLabel)}</span><button type="button" class="media-ai-disclosure" data-toggle-ai aria-expanded="${isExpanded}">${isExpanded ? "▴ Title" : "▾ Title"}</button></td><td>${statusControl(article)}</td></tr>${isExpanded ? `<tr class="media-ai-expanded"><td colspan="9">${titleEditorHtml(article)}</td></tr>` : ""}`;
  }

  function bulkToolbarHtml() {
    const count = state.selectedArticleIds.size;
    return `<div class="media-bulk-toolbar"><strong>${count} selected</strong><label class="media-field"><span>Change Article Status to</span><select data-bulk-status ${count ? "" : "disabled"}>${bulkStatusOptions()}</select></label>${socialSelectionHtml("bulk", unavailableSocialOptions("Choose Approved to select social destinations."), true)}<button type="button" class="media-button media-button--primary" data-save-bulk ${count ? "" : "disabled"}>Save</button><button type="button" class="media-button" data-check-image-repair ${count && count <= MAX_IMAGE_REPAIR_BATCH ? "" : "disabled"}>Check image repair</button><span class="media-subtext">Current loaded rows only · maximum ${MAX_BATCH_SELECTION}; image repair batches up to ${MAX_IMAGE_REPAIR_BATCH}</span><div data-bulk-message>${state.batchMessage ? message(state.batchMessage.text, state.batchMessage.kind) : ""}</div><div data-image-repair-panel>${imageRepairPanelHtml()}</div></div>`;
  }

  function articleTableHtml(error = "") {
    const rows = state.articleRows.map(article => article.syndication_group
      ? syndicationGroupRow(article) : articleRow(article)).join("");
    const selectedLoaded = state.articles.filter(article => state.selectedArticleIds.has(String(article.id))).length;
    const allSelected = state.articles.length > 0 && selectedLoaded === state.articles.length;
    return `${error ? message(error, "error") : ""}${bulkToolbarHtml()}<div class="media-table-wrap"><table class="media-table">
      <thead><tr><th class="media-select-cell"><input type="checkbox" data-select-all aria-label="Select all currently loaded articles"${allSelected ? " checked" : ""}></th><th>Image</th><th>Title</th><th>Publication</th><th>Author</th><th>Published UTC</th><th>Approved UTC</th><th>Title Status</th><th>Article Status</th></tr></thead>
      <tbody>${rows || `<tr><td colspan="9" class="media-empty">No articles match these filters.</td></tr>`}</tbody>
    </table></div>${state.articleHasMore ? `<div class="media-actions"><button class="media-button" data-load-more-articles>Load more</button></div>` : ""}`;
  }

  async function renderArticles(append) {
    const sequence = ++articleRefreshSequence;
    if (!append) {
      setView(`<section class="media-card"><div class="media-loading">Loading Articles…</div></section>`);
    }
    try {
      await ensureSelectors();
      const cursor = append ? state.articleCursor : null;
      let aiUsageUnavailable = false;
      const [data, usage] = await Promise.all([request("articles", { params: articleParams(cursor) }), request("ai-usage", { params: new URLSearchParams({ limit: "1" }) }).catch(() => {
        aiUsageUnavailable = true;
        return null;
      })]);
      if (sequence !== articleRefreshSequence) return;
      state.aiUsage = usage;
      state.aiUsageUnavailable = aiUsageUnavailable;
      receiveArticleRows(data.articles || [], append);
      state.articleCursor = data.page?.next_cursor || null;
      state.articleHasMore = Boolean(data.page?.has_more);
      setView(`<section class="media-card"><div class="media-toolbar"><div><h3>Articles</h3><p>Authoritative Media D1 editorial state.</p></div>
        <div class="media-actions"><button class="media-button" data-open-bluesky>Bluesky</button><button class="media-button" data-open-facebook>Facebook</button><button class="media-button" data-open-threads>Threads</button></div></div>
        <form class="media-url-form" data-url-lookup><label class="media-field media-field--grow"><span>Search / Add article URL</span><input name="url" type="url" required placeholder="https://publisher.example/article"></label><button class="media-button media-button--primary">Search</button></form>
        <div data-url-result></div>${aiUsageHtml()}<details class="media-syndication" data-syndication-panel><summary>Possible syndicated articles · cross-publisher review</summary><p>Unverified publisher-title matches. This is separate from the automatic <strong>Possible duplicate</strong> safety hold. Article Status and social/email publication remain independent.</p><div data-syndication-content></div></details>
        <details class="media-syndication" data-editorial-activity><summary>Syndication actions and future rejection rules</summary><div data-editorial-content></div></details></section>
        <section class="media-card"><div class="media-toolbar"><form class="media-toolbar__group" data-table-search><label class="media-field"><span>Search existing rows</span><input name="q" type="search" value="${esc(state.filters.q)}" placeholder="Title, URL or author"></label><button class="media-button">Search</button><button type="button" class="media-button" data-clear-filters>Clear filters</button></form></div>
          ${filterPanel()}<div class="media-article-controls">${articleSortControl()}<label><input type="checkbox" data-group-syndicated${groupSyndicated() ? " checked" : ""}${pendingOnly() ? "" : " disabled"}> Group syndicated candidates</label></div><div data-article-table>${articleTableHtml()}</div></section>`);
      bindArticleEvents();
    } catch (error) {
      if (sequence !== articleRefreshSequence) return;
      setView(`<section class="media-card"><h3>Articles</h3>${message(error.message || "Media admin unavailable.", "error")}</section>`);
    }
  }

  async function refreshArticleTable(append = false, savedNotice = "") {
    const table = state.root.querySelector("[data-article-table]");
    if (!table) return;
    const refreshSequence = ++articleRefreshSequence;
    const summary = state.root.querySelector("[data-active-filters]");
    if (summary) summary.textContent = activeFilterSummary();
    table.setAttribute("aria-busy", "true");
    const loadMore = table.querySelector("[data-load-more-articles]");
    if (loadMore) loadMore.disabled = true;
    try {
      const cursor = append ? state.articleCursor : null;
      const data = await request("articles", { params: articleParams(cursor) });
      if (refreshSequence !== articleRefreshSequence) return;
      receiveArticleRows(data.articles || [], append);
      state.articleCursor = data.page?.next_cursor || null;
      state.articleHasMore = Boolean(data.page?.has_more);
      table.innerHTML = articleTableHtml();
      bindArticleTableEvents();
    } catch (error) {
      if (refreshSequence !== articleRefreshSequence) return;
      const detail = error.message || "Media admin unavailable.";
      table.innerHTML = articleTableHtml(savedNotice
        ? `${savedNotice} The article list could not be refreshed. ${detail}`
        : detail);
      bindArticleTableEvents();
    } finally {
      if (refreshSequence === articleRefreshSequence) table.removeAttribute("aria-busy");
    }
  }

  function syncArticleFilterControls() {
    const search = state.root.querySelector("[data-table-search] input[name='q']");
    if (search) search.value = state.filters.q;
    const sort = state.root.querySelector("[data-article-sort]");
    if (sort) sort.value = state.filters.sort;
    const grouped = state.root.querySelector("[data-group-syndicated]");
    if (grouped) {
      grouped.checked = groupSyndicated();
      grouped.disabled = !pendingOnly();
    }
    state.root.querySelectorAll("[data-filter]").forEach(input => {
      input.checked = state.filters[input.dataset.filter].has(input.value);
    });
    state.root.querySelectorAll("[data-filter-radio]").forEach(input => {
      input.checked = state.filters[input.dataset.filterRadio] === input.value;
    });
    updateFilterScrolls();
  }

  function pendingOnly() {
    return state.filters.status.size === 1 && state.filters.status.has("pending");
  }

  function groupSyndicated() {
    return pendingOnly() && (state.groupSyndicated ?? true);
  }

  function updateLoadedArticles() {
    state.articles = state.articleRows.flatMap(row => row.syndication_group
      ? (state.memberPages.get(row.syndication_group.id)?.articles || []) : [row]);
    pruneArticleSelectionToLoadedRows();
  }

  function receiveArticleRows(rows, append) {
    if (!append) state.memberPages.clear();
    const key = row => row.syndication_group ? `group:${row.syndication_group.id}` : `article:${row.id}`;
    const loaded = new Map((append ? state.articleRows : []).map(row => [key(row), row]));
    rows.forEach(row => loaded.set(key(row), row));
    state.articleRows = [...loaded.values()];
    updateLoadedArticles();
  }

  function syndicationCounts(counts) {
    return ["pending", "approved", "hidden", "rejected"].map(status =>
      `${Number(counts[status])} ${STATUS_LABELS[status]}`).join(" · ");
  }

  function syndicationGroupRow(article) {
    const group = article.syndication_group;
    const page = state.memberPages.get(group.id);
    const id = Number(group.id);
    const title = displayTitleWrapping(article.title);
    const members = page?.articles || [];
    return `<tr class="media-syndication-row"><td colspan="9">
      <strong>${esc(title)}</strong><span class="media-subtext">Possible syndicated copies · ${group.matching} match filters · ${group.total} in whole group</span>
      <span class="media-subtext">${esc(syndicationCounts(group))} · ${group.different_reporting} reviewed as different reporting</span>
      <div class="media-actions">
        <button type="button" class="media-button" aria-expanded="${Boolean(page)}" data-group-expand="${id}">${page ? "Collapse members" : "Expand members"}</button>
        <button type="button" class="media-button" data-review-group="${id}">Review syndication</button>
        ${group.pending ? `<button type="button" class="media-button" data-group-reject="${id}">Reject all Pending copies</button>
          <button type="button" class="media-button" data-group-keep="${id}">Keep selected article; reject other Pending copies</button>` : ""}
      </div><div role="status" data-group-feedback="${id}">${page?.choosing ? "Choose Keep this article beside the member you want to retain. Browse member pages to find it." : ""}</div>
    </td></tr>${page ? `<tr class="media-syndication-member-nav"><td colspan="9">Whole-group members · ${members.length} on this page · includes articles outside the current filters</td></tr>
      ${members.map(member => articleRow(member, id)).join("")}
      <tr class="media-syndication-member-nav"><td colspan="9" class="media-actions">
        ${page.cursor ? `<button class="media-button" data-group-first="${id}">First members</button>` : ""}
        ${page.next ? `<button class="media-button" data-group-next="${id}">More members</button>` : ""}
      </td></tr>` : ""}`;
  }

  async function showMemberPage(id, cursor, choosing, button) {
    const table = state.root.querySelector("[data-article-table]");
    const feedback = table.querySelector(`[data-group-feedback="${id}"]`);
    const sequence = articleRefreshSequence;
    button.disabled = true;
    feedback.textContent = "Loading group members…";
    try {
      const params = new URLSearchParams({ syndication_group_id: String(id), sort: state.filters.sort, limit: "20" });
      if (cursor) params.set("cursor", cursor);
      const data = await request("articles", { params });
      if (!table.isConnected || !button.isConnected || sequence !== articleRefreshSequence) return;
      state.memberPages.set(id, { articles: data.articles || [], cursor, next: data.page?.next_cursor, choosing });
      redrawArticleRows(table);
      table.querySelector(`[data-group-expand="${id}"]`)?.focus();
    } catch (error) {
      feedback.innerHTML = message(error.message, "error");
    } finally {
      button.disabled = false;
    }
  }

  function redrawArticleRows(table) {
    updateLoadedArticles();
    table.innerHTML = articleTableHtml();
    bindArticleTableEvents();
  }

  function openSyndicationReview(id) {
    const panel = state.root.querySelector("[data-syndication-panel]");
    panel.dataset.loaded = "true";
    panel.open = true;
    syndication.memberAfter = 0;
    syndication.historyAfter = 0;
    syndicationContent().innerHTML = '<button class="media-button" data-review-all>Browse title groups</button><div data-syndication-detail></div>';
    syndicationContent().querySelector("[data-review-all]").addEventListener("click", () => void loadSyndicationGroups());
    panel.scrollIntoView({ block: "nearest" });
    void loadSyndicationDetail(id);
  }

  function bindSyndicationGroupRows() {
    const table = state.root.querySelector("[data-article-table]");
    if (!table) return;
    table.querySelectorAll("[data-group-expand]").forEach(button => button.addEventListener("click", () => {
      const id = Number(button.dataset.groupExpand);
      if (state.memberPages.delete(id)) {
        redrawArticleRows(table);
        table.querySelector(`[data-group-expand="${id}"]`)?.focus();
      } else void showMemberPage(id, null, false, button);
    }));
    table.querySelectorAll("[data-group-first], [data-group-next], [data-group-keep]").forEach(button =>
      button.addEventListener("click", () => {
        const id = Number(button.dataset.groupFirst || button.dataset.groupNext || button.dataset.groupKeep);
        const page = state.memberPages.get(id);
        void showMemberPage(id, button.dataset.groupNext ? page.next : null,
          Boolean(button.dataset.groupKeep || page?.choosing), button);
      }));
    table.querySelectorAll("[data-review-group]").forEach(button => button.addEventListener("click",
      () => openSyndicationReview(Number(button.dataset.reviewGroup))));
    table.querySelectorAll("[data-group-reject], [data-keep-member]").forEach(button => button.addEventListener("click", () => {
      const groupId = Number(button.dataset.groupReject || button.dataset.keepMember);
      const row = state.articleRows.find(article => article.syndication_group?.id === groupId);
      const keeperId = button.dataset.keepMember ? Number(button.closest("[data-article-id]").dataset.articleId) : null;
      const keeper = state.articles.find(article => article.id === keeperId);
      openEditorialPreview(groupId, row.title, keeper);
    }));
  }

  function editorialDialog(title, content) {
    let dialog = document.querySelector("#media-editorial-dialog");
    if (!dialog) {
      dialog = document.createElement("dialog");
      dialog.className = "media-detail";
      dialog.id = "media-editorial-dialog";
      dialog.setAttribute("aria-labelledby", "media-editorial-title");
      document.body.append(dialog);
    }
    dialog.innerHTML = `<div class="media-detail__inner"><div class="media-detail__header">
      <h3 id="media-editorial-title">${esc(title)}</h3><button type="button" class="media-button" data-editorial-close>Close</button></div>
      <div data-editorial-dialog-content>${content}</div></div>`;
    dialog.querySelector("[data-editorial-close]").addEventListener("click", () => dialog.close());
    if (!dialog.open) dialog.showModal();
    return dialog.querySelector("[data-editorial-dialog-content]");
  }

  const EDITORIAL_ERRORS = {
    syndication_preview_stale_or_action_in_progress: "The group changed, the preview expired, or an action is already in progress. Reopen the group to preview again or view saved progress.",
    syndication_rule_already_active: "A future rejection rule is already active. Manage it in Syndication actions and future rejection rules.",
    syndication_rule_reference_ambiguous: "The group has different-reporting evidence or incomplete publisher references. Future rejection is unavailable.",
    syndication_rule_changed_or_references_stale: "The rule or its publisher references changed. Refresh the rule and review the group.",
    syndication_keeper_changed: "The selected article changed. Refresh the group before selecting a keeper.",
    syndication_keeper_ineligible: "The selected article is no longer eligible to be kept in this group action.",
    syndication_no_pending_targets: "The group has no eligible Pending articles to reject.",
    syndication_group_no_eligible_cross_publisher_peers: "The group has fewer than two eligible publisher domains after different-reporting exclusions.",
    syndication_action_group_too_large: "This group exceeds the 2,000-member action limit.",
  };

  function editorialError(error) {
    return message(EDITORIAL_ERRORS[error.message] || error.message, "error");
  }

  function openEditorialPreview(id, title, keeper) {
    const label = keeper ? "Keep selected article; reject other Pending copies" : "Reject all Pending copies";
    const target = editorialDialog(label, `<p>${esc(title)}</p>
      ${keeper ? `<p>Keep ${esc(keeper.publisher)} · ${esc(keeper.title)} · ${esc(STATUS_LABELS[keeper.status])}</p>` : ""}
      <form class="media-syndication-form"><label class="media-field"><span>Reason for rejection</span><textarea name="rationale" required maxlength="500"></textarea></label>
        ${keeper ? "" : '<label><input type="checkbox" name="future"> Reject future matching Pending copies of this story for the next 7 days</label>'}
        <div><button type="submit" class="media-button">Preview whole-group scope</button></div>
        <div role="status" data-editorial-output></div></form>`);
    const form = target.querySelector("form");
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const values = new FormData(form);
      const output = target.querySelector("[data-editorial-output]");
      const button = form.querySelector("button");
      button.disabled = true;
      output.textContent = "Reading current whole-group scope…";
      try {
        const preview = await request(`syndication/${id}/editorial/preview`, { method: "POST", body: {
          keeper_id: keeper?.id ?? null, future_rejection: values.get("future") === "on",
          rationale: String(values.get("rationale")).trim(),
        } });
        if (!target.isConnected) return;
        showEditorialConfirmation(target, preview, label);
      } catch (error) {
        output.innerHTML = editorialError(error);
        button.disabled = false;
      }
    });
  }

  function showEditorialConfirmation(target, preview, label) {
    const { action, keeper, title } = preview;
    const scope = action.scope;
    target.innerHTML = `<p><strong>${esc(title)}</strong></p>
      <p>Reject <strong>${action.target_count}</strong> eligible Pending articles across the whole group, including rows outside current filters and member pages.</p>
      <p>${scope.total} group members · ${esc(syndicationCounts(scope.statuses))}</p>
      <p>Excluded from rejection: ${scope.total - action.target_count} · ${scope.pending_different_reporting} Pending articles reviewed as different reporting${scope.pending_without_peer ? ` · ${scope.pending_without_peer} Pending articles without another eligible publisher domain` : ""}.</p>
      ${keeper ? `<p>Keep <a href="${esc(keeper.canonical_url)}" target="_blank" rel="noopener noreferrer">${esc(keeper.publisher)} · ${esc(keeper.title)}</a> in its current ${esc(STATUS_LABELS[keeper.status])} status. Public News representative stays as recorded.</p>` : ""}
      ${action.future_rejection ? `<p><strong>Future copies:</strong> Activate on confirmation. Expires seven days after activation (UTC). Projected expiry ${esc(formatUtcDateTime(preview.projected_rule_expiry))}. Eligible new exact-title copies from other publishers that would ordinarily enter Pending will be rejected.</p>` : ""}
      <p>Reason: ${esc(action.rationale)}. Confirm by ${esc(formatUtcDateTime(action.preview_expires_at))}.</p>
      <div class="media-actions"><button type="button" class="media-button media-button--primary" data-confirm-editorial${action.target_count || action.future_rejection ? "" : " disabled"}>Confirm whole-group rejection</button>
      <button type="button" class="media-button" data-cancel-editorial>Cancel</button></div>
      <div role="status" data-editorial-output></div>`;
    const path = `syndication/${action.group_id}/editorial/${action.id}`;
    const dialog = target.closest("dialog");
    const close = dialog.querySelector("[data-editorial-close]");
    const cancel = target.querySelector("[data-cancel-editorial]");
    const button = target.querySelector("[data-confirm-editorial]");
    cancel.addEventListener("click", () => dialog.close());
    button.addEventListener("click", async () => {
      const blockEscape = event => event.preventDefault();
      dialog.addEventListener("cancel", blockEscape);
      close.disabled = cancel.disabled = button.disabled = true;
      target.querySelector("[data-editorial-output]").textContent = "Submitting confirmation…";
      try {
        const result = await request(`${path}/confirm`, { method: "POST", body: { confirm_entire_group: true } });
        if (target.isConnected) void runEditorialAction(target, result.action, label);
      } catch (error) {
        if (!target.isConnected) return;
        target.querySelector("[data-editorial-output]").innerHTML = editorialError(error);
        cancel.disabled = button.disabled = false;
      } finally {
        dialog.removeEventListener("cancel", blockEscape);
        close.disabled = false;
      }
    });
  }

  function progressText(op) {
    return `${op.committed} rejected · ${op.conflicted} conflicted · ${op.remaining} remaining`;
  }

  async function runEditorialAction(target, op, title) {
    const path = `syndication/${op.group_id}/editorial/${op.id}`;
    const dialog = target.closest("dialog");
    target.innerHTML = `<p role="status" data-operation-progress></p>
      ${op.rule_expires_at ? `<p>Confirmed future rejection window ends ${esc(formatUtcDateTime(op.rule_expires_at))}. Manage the rule under Syndication actions and future rejection rules.</p>` : ""}
      <div data-operation-result></div>`;
    const progress = target.querySelector("[data-operation-progress]");
    const result = target.querySelector("[data-operation-result]");
    const render = () => {
      progress.textContent = `${progressText(op)} · ${op.scope.total - op.target_count} excluded`;
    };
    render();
    try {
      while (op.remaining && dialog.open && target.isConnected) {
        const response = await request(`${path}/advance`, { method: "POST", body: { after_id: op.after_id } });
        if (response.action.after_id <= op.after_id && response.action.remaining) {
          throw new Error("The action did not advance. Reload progress to resume.");
        }
        op = response.action;
        render();
      }
      if (!op.remaining) result.innerHTML = message(op.conflicted
        ? "Finished with conflicts. Review the remaining articles before making another decision."
        : "Confirmed action complete.", op.conflicted ? "" : "success");
    } catch (error) {
      result.innerHTML = `${editorialError(error)}<button class="media-button" data-resume-editorial>Reload progress and resume</button>`;
      result.querySelector("button").addEventListener("click", () => void resumeEditorialAction(op.group_id, op.id, title));
    } finally {
      articleDetailCache.clear();
      void refreshArticleTable();
      if (syndication.group?.group.id === op.group_id &&
          state.root.querySelector("[data-syndication-panel]")?.open) {
        void loadSyndicationDetail(op.group_id);
      }
      if (state.root.querySelector("[data-editorial-activity]")?.open) void loadEditorialActivity();
    }
  }

  async function resumeEditorialAction(id, actionId, title) {
    const target = editorialDialog(title, '<p role="status">Reading saved progress…</p>');
    try {
      const data = await request(`syndication/${id}/editorial/${actionId}`);
      if (target.isConnected && target.closest("dialog").open) void runEditorialAction(target, data.action, title);
    } catch (error) { target.innerHTML = editorialError(error); }
  }

  function openRuleChange(rule, action) {
    const renewing = action === "renew";
    const title = renewing ? "Renew future rejection rule" : "Cancel future rejection rule";
    const target = editorialDialog(title, `<p>${esc(rule.title)}</p>
      <p>${renewing ? "Starts a new seven-day UTC window from confirmation for eligible newly discovered Pending copies."
        : "Stops future automatic rejections under this rule. Previous rejections remain in editorial history."}</p>
      <form class="media-syndication-form">
        ${renewing ? '<label class="media-field"><span>Reason for renewal</span><textarea name="rationale" required maxlength="500"></textarea></label>' : ""}
        <div><button type="submit" class="media-button media-button--primary">${esc(title)}</button></div>
        <div role="status"></div></form>`);
    const requestId = crypto.randomUUID();
    target.querySelector("form").addEventListener("submit", async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const button = form.querySelector("button");
      button.disabled = true;
      const body = { action, rule_id: rule.id, confirm: true };
      if (renewing) {
        body.rationale = String(new FormData(form).get("rationale")).trim();
        body.expected_state = rule.state;
        body.expected_ended_at = rule.ended_at;
      }
      try {
        await request(`syndication/${rule.group_id}/editorial/rules`, { method: "POST", body, headers: { "Idempotency-Key": requestId } });
        target.innerHTML = message(renewing ? "Rule renewed." : "Rule cancelled.", "success");
        void loadEditorialActivity();
        if (syndication.group?.group.id === rule.group_id) void loadEditorialActivity(rule.group_id);
      } catch (error) {
        form.querySelector("[role=status]").innerHTML = editorialError(error);
        button.disabled = false;
      }
    });
  }

  function bindEditorialActivity(target, data, navigate, cursors) {
    const actions = data.actions || [];
    const rules = data.rules || [];
    const ruleRows = rules.map(rule => `<li><strong>${esc(rule.title)}</strong> · ${esc(rule.state)} · ${rule.applied_count} applied
        <span class="media-subtext">Activated ${esc(formatUtcDateTime(rule.activated_at))} · expires ${esc(formatUtcDateTime(rule.expires_at))} · ${rule.reference_count} references</span>
        <span class="media-subtext">${esc(rule.actor_type.replaceAll("_", " "))} · ${esc(rule.rationale)}</span>
        ${rule.blocked_reason ? `<span class="media-subtext">Matches return to normal policy · ${rule.blocked_reason === "stale_references" ? "reference metadata changed" : "different reporting recorded"}</span>` : ""}
        ${rule.ended_at ? `<span class="media-subtext">Ended ${esc(formatUtcDateTime(rule.ended_at))} · ${esc(rule.ended_by.replaceAll("_", " "))}</span>` : ""}
        ${rule.state === "active" ? `<button class="media-button" data-cancel-rule="${esc(rule.id)}">Cancel rule</button>` : ""}
        ${rule.latest && !rule.blocked_reason ? `<button class="media-button" data-renew-rule="${esc(rule.id)}">Renew for seven days</button>` : ""}</li>`);
    target.innerHTML = `<h4>Group rejection actions</h4>${actions.length ? `<ul>${actions.map(op =>
      `<li><strong>${esc(op.title)}</strong> · ${esc(progressText(op))} <button class="media-button" data-resume-action="${esc(op.id)}">${op.remaining ? "Resume action" : "View outcome"}</button></li>`).join("")}</ul>` : "<p>No confirmed group actions.</p>"}
      ${data.actions_next ? '<button class="media-button" data-more-actions>Older actions</button>' : ""}
      ${cursors.actions_before ? '<button class="media-button" data-first-actions>Newest actions</button>' : ""}
      <h4>Future rejection rules</h4>${ruleRows.length ? `<ul>${ruleRows.join("")}</ul>` : "<p>No rules recorded.</p>"}
      ${data.rules_next ? '<button class="media-button" data-more-rules>Older rules</button>' : ""}
      ${cursors.rules_before ? '<button class="media-button" data-first-rules>Newest rules</button>' : ""}`;
    target.querySelector("[data-more-actions]")?.addEventListener("click", () => navigate({ ...cursors, actions_before: data.actions_next }));
    target.querySelector("[data-first-actions]")?.addEventListener("click", () => navigate({ ...cursors, actions_before: null }));
    target.querySelector("[data-more-rules]")?.addEventListener("click", () => navigate({ ...cursors, rules_before: data.rules_next }));
    target.querySelector("[data-first-rules]")?.addEventListener("click", () => navigate({ ...cursors, rules_before: null }));
    target.querySelectorAll("[data-resume-action]").forEach(button => button.addEventListener("click", () => {
      const op = actions.find(item => item.id === button.dataset.resumeAction);
      void resumeEditorialAction(op.group_id, op.id, op.title);
    }));
    target.querySelectorAll("[data-cancel-rule], [data-renew-rule]").forEach(button => button.addEventListener("click", () => {
      const rule = rules.find(item => item.id === (button.dataset.cancelRule || button.dataset.renewRule));
      openRuleChange(rule, button.dataset.cancelRule ? "cancel" : "renew");
    }));
  }

  async function loadEditorialActivity(groupId = null, cursors = {}) {
    const target = groupId === null ? state.root.querySelector("[data-editorial-content]")
      : state.root.querySelector("[data-group-editorial-activity] > div");
    if (!target) return;
    const params = new URLSearchParams();
    Object.entries(cursors).forEach(([key, value]) => { if (value) params.set(key, String(value)); });
    target.setAttribute("aria-busy", "true");
    try {
      const data = await request(groupId === null ? "syndication/editorial" : `syndication/${groupId}/editorial`, { params });
      if (!target.isConnected) return;
      bindEditorialActivity(target, data, page => void loadEditorialActivity(groupId, page), cursors);
      if (groupId !== null) return;
      const diagnostics = document.createElement("details");
      diagnostics.innerHTML = '<summary>Pending syndication index diagnostics</summary><div></div>';
      target.append(diagnostics);
      diagnostics.addEventListener("toggle", () => {
        if (diagnostics.open && !diagnostics.dataset.loaded) {
          diagnostics.dataset.loaded = "true";
          void loadSyndicationDiagnostics(diagnostics.querySelector("div"));
        }
      });
    } catch (error) { target.innerHTML = editorialError(error); }
    finally { target.removeAttribute("aria-busy"); }
  }

  async function loadSyndicationDiagnostics(target, after = 0, through = null) {
    target.textContent = "Reading a bounded Pending diagnostics page…";
    try {
      const params = new URLSearchParams({ status: "pending", after: String(after) });
      if (through !== null) params.set("through_id", String(through));
      const data = await request("syndication/metadata-diagnostics", { params });
      target.innerHTML = `<p>${data.gaps.length} eligible gaps in ${data.considered} Pending records checked on this page.</p>
        ${data.gaps.length ? `<ul>${data.gaps.map(gap => `<li>${gap.article_id} · ${esc(gap.reason)} · ${esc(gap.title)}</li>`).join("")}</ul>` : ""}
        ${!data.complete ? '<button class="media-button">Next diagnostics page</button>' : ""}`;
      target.querySelector("button")?.addEventListener("click", () =>
        void loadSyndicationDiagnostics(target, data.next_after, data.through_id));
    } catch (error) { target.innerHTML = editorialError(error); }
  }

  const syndication = { after: 0, view: "open", group: null, memberAfter: 0, historyAfter: 0,
    sequence: 0 };
  const SYNDICATION_CLASS_LABELS = { candidate: "Candidate / unverified",
    confirmed_syndicated: "Confirmed syndicated copy", not_duplicate: "Related / different reporting",
    insufficient_evidence: "Insufficient evidence" };

  function syndicationContent() { return state.root.querySelector("[data-syndication-content]"); }

  function publisherReviewLink(url, label) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" || parsed.username || parsed.password) return esc(url);
      return `<a href="${esc(parsed.href)}" target="_blank" rel="noopener noreferrer">${esc(label || url)}</a>`;
    } catch { return esc(url); }
  }

  async function loadSyndicationGroups(after = 0) {
    const sequence = ++syndication.sequence;
    const target = syndicationContent();
    if (!target) return;
    syndication.after = after;
    target.innerHTML = `<p role="status">Loading bounded candidate groups…</p>`;
    try {
      const data = await request("syndication", { params: new URLSearchParams({ after: String(after), view: syndication.view }) });
      if (sequence !== syndication.sequence || !target.isConnected) return;
      target.innerHTML = `<div class="media-actions"><label class="media-field"><span>Relationships</span><select data-syndication-view><option value="open"${syndication.view === "open" ? " selected" : ""}>Open review / confirmed groups</option><option value="all"${syndication.view === "all" ? " selected" : ""}>All, including different reporting</option></select></label><button class="media-button" data-syndication-refresh>Refresh from start</button></div>
        <p>Normalised exact original-title equality across publisher domains. Text comparison unavailable. Missing publication dates are allowed. Scanned ${esc(data.scanned_title_groups)} title groups in this page.</p>
        <div class="media-syndication__groups">${(data.groups || []).map(g => `<button class="media-button" data-syndication-group="${g.id}">${esc(g.normalised_title)} · review ${esc(g.revision)}</button>`).join("") || `<p>No candidate groups on this bounded page. Historical records require separately authorised metadata population.</p>`}</div>
        <div class="media-actions">${data.next_after !== null ? `<button class="media-button" data-syndication-next>Next title groups</button>` : `<span>End of indexed title groups.</span>`}</div><div data-syndication-detail></div>`;
      target.querySelector("[data-syndication-view]")?.addEventListener("change", event => {
        syndication.view = event.target.value; void loadSyndicationGroups();
      });
      target.querySelector("[data-syndication-refresh]")?.addEventListener("click", () => void loadSyndicationGroups());
      target.querySelector("[data-syndication-next]")?.addEventListener("click", () => void loadSyndicationGroups(data.next_after));
      target.querySelectorAll("[data-syndication-group]").forEach(button => button.addEventListener("click", () => {
        syndication.memberAfter = 0; syndication.historyAfter = 0;
        void loadSyndicationDetail(Number(button.dataset.syndicationGroup));
      }));
    } catch (error) {
      if (sequence === syndication.sequence && target.isConnected) target.innerHTML = message(error.message, "error");
    }
  }

  function syndicationDateEvidence(member, representative) {
    const a = Date.parse(member.published_at || "");
    const b = Date.parse(representative?.published_at || "");
    if (!Number.isFinite(a) || !Number.isFinite(b)) return "Publication-date comparison unavailable.";
    const days = Math.abs(a - b) / 86400000;
    return days >= 1 ? `Publication dates differ by ${Math.round(days * 10) / 10} days; review this discrepancy.` : "Publication dates are within one day; this does not confirm syndication.";
  }

  async function loadSyndicationDetail(id, feedback = "") {
    const target = syndicationContent()?.querySelector("[data-syndication-detail]");
    if (!target) return;
    const sequence = ++syndication.sequence;
    target.innerHTML = `<p role="status">Loading comparison evidence…</p>`;
    try {
      const data = await request(`syndication/${id}`, { params: new URLSearchParams({
        after: String(syndication.memberAfter), history_after: String(syndication.historyAfter) }) });
      if (sequence !== syndication.sequence || !target.isConnected) return;
      syndication.group = data;
      const g = data.group;
      const members = data.members || [];
      const representatives = new Map(members.map(m => [m.id, m]));
      if (data.representative?.valid === 1 && data.representative.group_id === g.id) {
        representatives.set(data.representative.id, data.representative);
      }
      target.innerHTML = `<h4>Possible syndicated article · group ${g.id}</h4>${feedback ? message(feedback, "success") : ""}
        <p>Match evidence: normalised exact publisher headline; different publisher domains and canonical identities. Each member needs its own explicit relationship decision.</p>
        <p>${esc(data.text_comparison_reason)} Confirm same text is unavailable. Open the publisher links below to review the reporting manually.</p>
        ${data.needs_representative_review ? message("Representative needs review. It is ineligible or its comparison evidence changed; confirmed secondary copies fail open to normal News eligibility.", "error") : ""}
        ${data.representative ? `<p>Current preferred publication: ${publisherReviewLink(data.representative.canonical_url, data.representative.title)} · ${esc(data.representative.publisher)} · ${esc(data.representative.status)}</p>` : ""}
        <details data-group-editorial-activity><summary>Group rejection actions and future rules</summary><div></div></details>
        <label class="media-field"><span>Comparison representative / preferred publication</span><select data-syndication-representative><option value="">Choose explicitly</option>${[...representatives.values()].map(m => `<option value="${m.id}"${g.representative_article_id === m.id ? " selected" : ""}>${esc(m.publisher)} · ${esc(m.title)} · ${esc(m.status)}</option>`).join("")}</select></label>
        <p>Choosing a different representative resets every earlier relationship and suppression in this group. Save explicitly below to apply the choice. Pending, Hidden and Rejected representatives never become public through this workflow.</p>
        <div class="media-syndication__members">${members.map(m => `<section class="media-syndication__member" data-syndication-member="${m.id}"><h5>${esc(m.title)}</h5>
          <p>${esc(m.publisher)} · ${esc(m.publisher_domain)} · Article Status: ${esc(STATUS_LABELS[m.status] || m.status)}</p>
          <p>Original URL: ${publisherReviewLink(m.original_url)}${m.original_url !== m.canonical_url ? `<br>Canonical URL: ${publisherReviewLink(m.canonical_url)}` : ""}</p>
          <p>Published: ${esc(formatPublishedDateTime(m.published_at))} · Discovered: ${esc(formatUtcDateTime(m.discovered_at))}</p>
          <p data-syndication-date>${esc(syndicationDateEvidence(m, data.representative))}</p>
          ${m.different_reporting ? "<p>A recorded different-reporting relationship excludes this article from whole-group rejection.</p>" : ""}
          <p>Recorded classification: ${esc(SYNDICATION_CLASS_LABELS[m.classification] || "Candidate / unverified")}${m.classification && !m.decision_current ? " · stale metadata; review again" : ""}. ${m.public_suppressed ? "Suppressed from public News while the representative remains eligible." : "Normal editorial visibility applies."}</p>
          ${m.rationale ? `<p>Review note: ${esc(m.rationale)} · ${esc(m.evidence_type)} · ${esc(formatUtcDateTime(m.reviewed_at))}</p>` : ""}
          <form data-syndication-form><label class="media-field"><span>Relationship to selected representative</span><select name="classification">${Object.entries(SYNDICATION_CLASS_LABELS).map(([value, label]) => `<option value="${value}"${m.decision_current && m.classification === value ? " selected" : ""}>${esc(label)}</option>`).join("")}<option value="confirmed_same_text" disabled>Confirm same text — comparison unavailable</option></select></label>
          <label><input name="reviewed" type="checkbox"> I reviewed this article and the selected representative at their publisher URLs.</label>
          <label><input name="suppress" type="checkbox"${m.decision_current && m.suppress ? " checked" : ""}> Suppress this confirmed secondary from public News while the representative is eligible.</label>
          <label class="media-field"><span>Bounded rationale / evidence note (no article text or quotations)</span><textarea name="rationale" maxlength="500" required rows="2">${esc(m.rationale || "")}</textarea></label>
          <p data-syndication-eligibility></p><button class="media-button" type="submit">Save relationship and visibility</button><button class="media-button" type="button" data-syndication-undo>Undo / review again</button></form></section>`).join("")}</div>
        <div class="media-actions"><button class="media-button" data-syndication-members-start>First members</button>${data.next_after !== null ? `<button class="media-button" data-syndication-members-next>More members (group continues)</button>` : ""}<button class="media-button" data-syndication-reset>Undo all group decisions and preference</button></div>
        <details><summary>Audited review and reversal history</summary>${(data.history || []).map(e => `<div class="media-syndication__history"><strong>${esc(e.action)} · revision ${esc(e.revision)} · ${esc(e.actor_type)} · ${esc(formatUtcDateTime(e.created_at))}</strong><pre>${esc(e.before_json)}</pre><pre>${esc(e.after_json)}</pre></div>`).join("") || "No operator decisions recorded."}${data.history_next_after !== null ? `<button class="media-button" data-syndication-history-next>More history</button>` : ""}</details><div role="status" data-syndication-feedback></div>`;
      const activity = target.querySelector("[data-group-editorial-activity]");
      activity.addEventListener("toggle", () => {
        if (activity.open) void loadEditorialActivity(id);
      });
      const select = target.querySelector("[data-syndication-representative]");
      const updateEligibility = () => target.querySelectorAll("[data-syndication-member]").forEach(section => {
        const m = members.find(member => member.id === Number(section.dataset.syndicationMember));
        const rep = representatives.get(Number(select.value));
        const eligible = Boolean(rep && rep.id !== m.id && rep.publisher_domain !== m.publisher_domain);
        section.querySelectorAll("button").forEach(button => { button.disabled = !eligible; });
        section.querySelector("[data-syndication-date]").textContent = syndicationDateEvidence(m, rep);
        section.querySelector("[data-syndication-eligibility]").textContent = eligible
          ? "This member can be reviewed against the selected representative." : "Choose a different publisher as representative to review this member.";
      });
      select.addEventListener("change", () => {
        target.querySelectorAll("[data-syndication-form]").forEach(form => {
          form.elements.classification.value = "candidate";
          form.elements.reviewed.checked = false;
          form.elements.suppress.checked = false;
        });
        updateEligibility();
      });
      updateEligibility();
      const save = async (m, form, undo = false) => {
        const rep = representatives.get(Number(select.value));
        if (!rep) return;
        const values = new FormData(form);
        const classification = undo ? "candidate" : String(values.get("classification"));
        const suppress = !undo && values.has("suppress");
        const reviewed = !undo && values.has("reviewed");
        if ((classification === "confirmed_syndicated" && !reviewed) || (suppress && classification !== "confirmed_syndicated")) {
          target.querySelector("[data-syndication-feedback]").innerHTML = message("Suppression requires confirmed syndication and manual review of both publisher URLs.", "error"); return;
        }
        const rationale = undo ? "Operator reset this member for renewed review." : String(values.get("rationale") || "").trim();
        if (!rationale) { form.reportValidity(); return; }
        const consequence = `${rep.id !== g.representative_article_id ? "Earlier relationships and suppression will reset. " : ""}${suppress ? "This secondary will be omitted from public News while the chosen representative is eligible." : "This member will use normal Article Status visibility."} Article Status and publication history stay unchanged.`;
        if (!window.confirm(consequence)) return;
        await mutateSyndication(id, g.revision, { action: "review", representative_article_id: rep.id,
          representative_metadata_revision: rep.metadata_revision, confirm_visibility_change: true,
          decisions: [{ article_id: m.id, metadata_revision: m.metadata_revision, classification,
            suppress, reviewed_publisher_urls: reviewed, rationale }] }, target);
      };
      target.querySelectorAll("[data-syndication-member]").forEach(section => {
        const m = members.find(member => member.id === Number(section.dataset.syndicationMember));
        const form = section.querySelector("form");
        form.addEventListener("submit", event => { event.preventDefault(); void save(m, form); });
        section.querySelector("[data-syndication-undo]").addEventListener("click", () => void save(m, form, true));
      });
      target.querySelector("[data-syndication-reset]").addEventListener("click", () => {
        if (!window.confirm("Restore normal editorial visibility for every member and clear the preferred publication? Review history will be retained.")) return;
        void mutateSyndication(id, g.revision, { action: "reset", confirm_visibility_change: true,
          rationale: "Operator reversed the group preference and all active relationship decisions." }, target);
      });
      target.querySelector("[data-syndication-members-start]").addEventListener("click", () => { syndication.memberAfter = 0; void loadSyndicationDetail(id); });
      target.querySelector("[data-syndication-members-next]")?.addEventListener("click", () => { syndication.memberAfter = data.next_after; void loadSyndicationDetail(id); });
      target.querySelector("[data-syndication-history-next]")?.addEventListener("click", () => { syndication.historyAfter = data.history_next_after; void loadSyndicationDetail(id); });
    } catch (error) {
      if (sequence === syndication.sequence && target.isConnected) target.innerHTML = message(error.message, "error");
    }
  }

  async function mutateSyndication(id, revision, body, target) {
    const buttons = [...target.querySelectorAll("button")];
    buttons.forEach(button => { button.disabled = true; });
    try {
      await request(`syndication/${id}/decisions`, { method: "POST", body,
        revision, idempotent: "syndication" });
      articleDetailCache.clear();
      await loadSyndicationDetail(id, "Decision saved. Public News visibility follows the recorded representative and normal editorial eligibility.");
    } catch (error) {
      target.querySelector("[data-syndication-feedback]").innerHTML = message(`${error.message}. Reload the group before retrying; its state or evidence may have changed.`, "error");
      // Keep edits disabled after a revision conflict; reload provides fresh evidence.
      const reload = document.createElement("button");
      reload.className = "media-button"; reload.textContent = "Reload group";
      reload.addEventListener("click", () => void loadSyndicationDetail(id));
      target.querySelector("[data-syndication-feedback]").append(reload);
    }
  }

  function bindArticleEvents() {
    state.root.querySelector("[data-editorial-activity]")?.addEventListener("toggle", event => {
      if (event.currentTarget.open) void loadEditorialActivity();
    });
    state.root.querySelector("[data-group-syndicated]")?.addEventListener("change", event => {
      state.groupSyndicated = event.target.checked;
      clearArticleSelection();
      void refreshArticleTable();
    });
    state.root.querySelector("[data-syndication-panel]")?.addEventListener("toggle", event => {
      if (event.currentTarget.open && !event.currentTarget.dataset.loaded) {
        event.currentTarget.dataset.loaded = "true";
        void loadSyndicationGroups();
      }
    });
    [["bluesky", openBlueskySettings], ["facebook", openFacebookSettings], ["threads", openThreadsSettings]].forEach(([key, open]) => {
      state.root.querySelector(`[data-open-${key}]`)?.addEventListener("click", () => {
        clearBulkSocialSelection();
        void open();
      });
    });
    state.root.querySelector("[data-url-lookup]")?.addEventListener("submit", event => { event.preventDefault(); void lookupUrl(new FormData(event.currentTarget).get("url")); });
    state.root.querySelector("[data-table-search]")?.addEventListener("submit", event => { event.preventDefault(); state.filters.q = String(new FormData(event.currentTarget).get("q") || "").trim(); clearArticleSelection(); void refreshArticleTable(); });
    state.root.querySelector("[data-clear-filters]")?.addEventListener("click", () => {
      state.filters = { status: new Set(["pending"]), source: new Set(), author: new Set(), hasImage: "", titleState: new Set(), q: "", sort: "published_desc" };
      state.groupSyndicated = null;
      clearArticleSelection();
      syncArticleFilterControls();
      const authorSearch = state.root.querySelector("[data-author-search]");
      if (authorSearch) authorSearch.value = "";
      state.root.querySelectorAll("[data-author-option]").forEach(option => { option.hidden = false; });
      state.root.querySelectorAll("[data-filter-scroll-viewport]").forEach(viewport => { viewport.scrollTop = 0; });
      updateFilterScrolls();
      void refreshArticleTable();
    });
    state.root.querySelector("[data-article-sort]")?.addEventListener("change", event => { state.filters.sort = event.target.value; clearArticleSelection(); void refreshArticleTable(); });
    state.root.querySelectorAll("[data-filter]").forEach(input => input.addEventListener("change", event => {
      const set = state.filters[event.target.dataset.filter]; event.target.checked ? set.add(event.target.value) : set.delete(event.target.value); clearArticleSelection(); syncArticleFilterControls(); void refreshArticleTable();
    }));
    state.root.querySelectorAll("[data-filter-radio]").forEach(input => input.addEventListener("change", event => { state.filters[event.target.dataset.filterRadio] = event.target.value; clearArticleSelection(); void refreshArticleTable(); }));
    state.root.querySelector("[data-author-search]")?.addEventListener("input", event => {
      const query = event.target.value.toLowerCase(); state.root.querySelectorAll("[data-author-option]").forEach(option => { option.hidden = !option.dataset.authorOption.includes(query); });
      updateFilterScrolls();
    });
    bindFilterScrolls();
    bindArticleTableEvents();
  }

  function bindArticleTableEvents() {
    bindSyndicationGroupRows();
    const articleTable = state.root.querySelector("[data-article-table]");
    articleTable?.querySelector("[data-check-image-repair]")?.addEventListener("click", () => void previewBulkImageRepair());
    if (articleTable && !articleTable.dataset.imageRepairBound) {
      articleTable.dataset.imageRepairBound = "true";
      articleTable.addEventListener("click", event => {
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest("[data-queue-image-repair]")) void queueBulkImageRepair();
      });
    }
    state.root.querySelector("[data-load-more-articles]")?.addEventListener("click", () => void refreshArticleTable(true));
    state.root.querySelector("[data-select-all]")?.addEventListener("change", event => {
      const ids = state.articles.map(article => String(article.id));
      if (event.target.checked) ids.forEach(id => state.selectedArticleIds.add(id));
      else ids.forEach(id => state.selectedArticleIds.delete(id));
      refreshSelectionControls();
    });
    state.root.querySelectorAll("[data-select-article]").forEach(input => input.addEventListener("change", event => {
      const id = String(event.target.closest("[data-article-id]").dataset.articleId);
      if (event.target.checked) state.selectedArticleIds.add(id); else state.selectedArticleIds.delete(id);
      refreshSelectionControls();
    }));
    state.root.querySelector("[data-bulk-status]")?.addEventListener("change", event => {
      const social = state.root.querySelector("[data-bulk-social]");
      if (social) {
        social.hidden = event.currentTarget.value !== "approved";
        clearSocialSelection(social);
      }
      refreshSelectionControls();
    });
    state.root.querySelector("[data-save-bulk]")?.addEventListener("click", () => void saveBulkStatus());
    bindSocialSelection(state.root.querySelector("[data-bulk-social]"), refreshSelectionControls);
    state.root.querySelectorAll("[data-status-control] select").forEach(select => select.addEventListener("change", event => {
      const control = event.target.closest("[data-status-control]");
      const current = control.dataset.current;
      const saved = control.querySelector(".media-save-state");
      if (event.target.value === current) {
        saved.outerHTML = `<span class="media-save-state" title="Saved/current" aria-label="Saved/current">💾</span>`;
      } else {
        saved.outerHTML = `<button type="button" class="media-save-state is-unsaved" title="Save status change" aria-label="Save status change">💾</button>`;
        control.querySelector("button")?.addEventListener("click", () => void saveStatus(control));
      }
    }));
    state.root.querySelectorAll("[data-article-id]").forEach(row => row.addEventListener("click", event => {
      if (event.target.closest("button,select,input,a")) return;
      void openArticle(Number(row.dataset.articleId));
    }));
    state.root.querySelectorAll("[data-open-article]").forEach(button => button.addEventListener("click", () => {
      void openArticle(Number(button.closest("[data-article-id]").dataset.articleId));
    }));
    state.root.querySelectorAll("[data-toggle-ai]").forEach(button => button.addEventListener("click", () => {
      const id = String(button.closest("[data-article-id]").dataset.articleId);
      state.expandedArticleIds.has(id) ? state.expandedArticleIds.delete(id) : state.expandedArticleIds.add(id);
      const table = state.root.querySelector("[data-article-table]"); table.innerHTML = articleTableHtml(); bindArticleTableEvents(); hydrateAiPreviewDetails();
    }));
    state.root.querySelectorAll("[data-media-thumb]").forEach(image => image.addEventListener("error", () => { image.outerHTML = `<span class="media-thumb-fallback">Image unavailable</span>`; }, { once: true }));
    state.root.querySelectorAll("[data-ai-id]").forEach(editor => bindTitleEditor(editor));
    hydrateAiPreviewDetails();
    refreshSelectionControls();
  }

  function clearArticleSelection() { state.selectedArticleIds.clear(); state.batchMessage = ""; state.imageRepairPreview = null; }

  function refreshSelectionControls() {
    const table = state.root.querySelector("[data-article-table]");
    if (!table) return;
    const count = state.selectedArticleIds.size;
    const repairKey = selectedArticles().map(article => String(article.id)).sort().join(",");
    if (state.imageRepairPreview && state.imageRepairPreview.selectionKey !== repairKey) state.imageRepairPreview = null;
    const selectedLoaded = state.articles.filter(article => state.selectedArticleIds.has(String(article.id))).length;
    const all = table.querySelector("[data-select-all]");
    if (all) { all.checked = state.articles.length > 0 && selectedLoaded === state.articles.length; all.indeterminate = selectedLoaded > 0 && selectedLoaded < state.articles.length; }
    table.querySelectorAll("[data-select-article]").forEach(input => { input.checked = state.selectedArticleIds.has(String(input.closest("[data-article-id]").dataset.articleId)); });
    const label = table.querySelector(".media-bulk-toolbar strong"); if (label) label.textContent = `${count} selected`;
    const target = table.querySelector("[data-bulk-status]"); const save = table.querySelector("[data-save-bulk]");
    if (target) {
      const previous = target.value;
      target.innerHTML = bulkStatusOptions(selectedArticles());
      if ([...target.options].some(option => option.value === previous)) target.value = previous;
      target.disabled = count === 0;
    }
    const social = table.querySelector("[data-bulk-social]");
    if (social) {
      const visible = count > 0 && target?.value === "approved";
      social.hidden = !visible;
      const selected = selectedArticles();
      const selectionKey = visible ? selected.map(article => `${article.id}:${article.status}`).sort().join(",") : "";
      if (social.dataset.selectionKey !== selectionKey) {
        social.dataset.selectionKey = selectionKey;
        const sequence = ++bulkEligibilitySequence;
        social.dataset.eligibilitySequence = String(sequence);
        social.innerHTML = socialOptionsHtml(unavailableSocialOptions("Checking eligibility for every selected article…"), "bulk");
        clearSocialSelection(social);
        if (visible) void loadBulkSocialEligibility(social, selected, sequence);
      }
      if (!visible) clearSocialSelection(social);
    }
    const directPublishMode = target?.value === "approved" && count > 0
      && selectedArticles().every(article => article.status === "approved");
    const socialSelected = hasSocialSelection(social);
    if (save) save.disabled = count === 0 || count > MAX_BATCH_SELECTION || !target?.value
      || (directPublishMode && !socialSelected);
    const output = table.querySelector("[data-bulk-message]"); if (output) output.innerHTML = state.batchMessage ? message(state.batchMessage.text, state.batchMessage.kind) : "";
    const checkRepair = table.querySelector("[data-check-image-repair]");
    if (checkRepair) checkRepair.disabled = count === 0 || count > MAX_IMAGE_REPAIR_BATCH;
    const repairPanel = table.querySelector("[data-image-repair-panel]");
    if (repairPanel) repairPanel.innerHTML = imageRepairPanelHtml();
  }

  async function previewBulkImageRepair() {
    const selected = selectedArticles();
    const ids = selected.map(article => Number(article.id));
    const selectionKey = ids.map(String).sort().join(",");
    if (!ids.length) return;
    if (ids.length > MAX_IMAGE_REPAIR_BATCH) {
      state.imageRepairPreview = { selectionKey, phase: "error", rows: [], error: `Select at most ${MAX_IMAGE_REPAIR_BATCH} articles for one bounded image-only batch.` };
      refreshSelectionControls();
      return;
    }
    state.imageRepairPreview = { selectionKey, phase: "loading", rows: [], error: "" };
    refreshSelectionControls();
    try {
      const params = new URLSearchParams({ ids: ids.join(","), scope: "image" });
      const data = await request("articles/metadata-repair", { params });
      const currentKey = selectedArticles().map(article => String(article.id)).sort().join(",");
      if (currentKey !== selectionKey) return;
      state.imageRepairPreview = { selectionKey, phase: "ready", rows: Array.isArray(data.articles) ? data.articles : [], error: "" };
    } catch (error) {
      state.imageRepairPreview = { selectionKey, phase: "error", rows: [], error: error.message || "Image repair eligibility is unavailable." };
    }
    refreshSelectionControls();
  }

  async function queueBulkImageRepair() {
    const preview = state.imageRepairPreview;
    if (!preview || preview.phase !== "ready") return;
    const selected = selectedArticles();
    const currentKey = selected.map(article => String(article.id)).sort().join(",");
    if (currentKey !== preview.selectionKey) {
      state.imageRepairPreview = null;
      refreshSelectionControls();
      return;
    }
    const eligible = preview.rows.filter(row => row.state === "eligible");
    if (!eligible.length) return;
    const excluded = preview.rows.length - eligible.length;
    const eligibleIds = new Set(eligible.map(row => Number(row.id)));
    const titleLines = selected.filter(article => eligibleIds.has(Number(article.id)))
      .map(article => `• #${article.id} ${(article.display_title || article.title).replace(/\s+/g, " ").trim()}`)
      .slice(0, MAX_IMAGE_REPAIR_BATCH).join("\n");
    if (!window.confirm(`Queue image-only repair for ${eligible.length} eligible selected article${eligible.length === 1 ? "" : "s"}? ${excluded} selected article${excluded === 1 ? " is" : "s are"} excluded.\n\nEligible articles:\n${titleLines}\n\nQueueing does not confirm image recovery.`)) return;
    state.imageRepairPreview = { ...preview, phase: "queueing" };
    refreshSelectionControls();
    try {
      const queued = await request("articles/metadata-repair", {
        method: "PUT", body: { ids: eligible.map(row => Number(row.id)), scope: "image" },
      });
      const returned = new Map((Array.isArray(queued.articles) ? queued.articles : []).map(row => [Number(row.id), row]));
      const rows = preview.rows.map(row => returned.get(Number(row.id)) || row);
      state.imageRepairPreview = { selectionKey: preview.selectionKey, phase: "queued", rows, error: "" };
      await refreshArticleTable(false);
      void renderImageDiagnostics(true);
    } catch (error) {
      state.imageRepairPreview = { ...preview, phase: "error", error: error.message || "The image repair queue request failed." };
      refreshSelectionControls();
    }
  }

  async function saveBulkStatus() {
    const table = state.root.querySelector("[data-article-table]"); const target = table?.querySelector("[data-bulk-status]")?.value;
    if (!target || !["approved", "rejected", "hidden"].includes(target)) return;
    const selected = selectedArticles();
    if (selected.length > MAX_BATCH_SELECTION) { state.batchMessage = { text: `Apply Article Status to at most ${MAX_BATCH_SELECTION} selected rows at a time.`, kind: "error" }; refreshSelectionControls(); return; }
    if (!selected.every(article => bulkStatusTargetEligible(article, target))) {
      state.batchMessage = { text: `Selected rows cannot all move to ${STATUS_LABELS[target]}.`, kind: "error" };
      refreshSelectionControls();
      return;
    }
    const changes = selected.map(article => ({ article, action: statusActionForTarget(article.status, target) })).filter(item => item.action);
    const save = table.querySelector("[data-save-bulk]"); save.disabled = true;
    const social = socialSelectionBody(target === "approved" ? table.querySelector("[data-bulk-social]") : null);
    const socialRequested = Object.values(social).some(Boolean);
    const approvedCount = selected.filter(article => article.status === "approved").length;
    if (approvedCount === selected.length && target === "approved" && !socialRequested) {
      refreshSelectionControls();
      return;
    }
    if (target === "approved") {
      if (socialRequested && approvedCount > 0 && approvedCount < selected.length) {
        state.batchMessage = { text: "For social publishing, select either only articles already Approved or only articles being moved to Approved.", kind: "error" };
        refreshSelectionControls();
        return;
      }
      try {
        const directPublish = approvedCount === selected.length;
        await request(directPublish ? "articles/bulk-publish" : "articles/bulk-approve", {
          method: "POST",
          idempotent: directPublish ? "bulk-publish" : "bulk-approve",
          body: {
            article_ids: directPublish ? selected.map(article => article.id) : changes.map(({ article }) => article.id),
            ...social,
          },
        });
        state.batchMessage = directPublish
          ? { text: `Social publication requests accepted for ${selected.length} selected article${selected.length === 1 ? "" : "s"}.`, kind: "success" }
          : { text: `${changes.length} changed${approvedCount ? ` · ${approvedCount} already Approved` : ""}.${socialRequested ? " Social publication requests accepted." : ""}`, kind: "success" };
        await refreshArticleTable(false);
      } catch (error) {
        const failures = Array.isArray(error.payload?.failures) ? error.payload.failures : [];
        const detail = failures.slice(0, MAX_BATCH_SELECTION).map(failure => {
          if (failure.admission_hold) return `Article ${boundedCode(failure.article_id)} · ${admissionReason(failure.admission_hold)}.`;
          const platform = SOCIAL_LABELS[failure.platform] || "Social";
          return `article ${boundedCode(failure.article_id)} (${platform}): ${directPublishUnavailableMessage(platform, failure.error)}`;
        }).join(" ");
        state.batchMessage = { text: detail ? `Bulk request rejected. ${detail}` : error.message, kind: "error" };
        refreshSelectionControls();
      }
      return;
    }
    const results = await Promise.allSettled(changes.map(({ article, action }) => request(`articles/${article.id}/${action}`, { method: "POST", idempotent: "status" })));
    const succeeded = results.filter(result => result.status === "fulfilled").length;
    const failed = results.length - succeeded;
    state.batchMessage = { text: `${succeeded} changed${selected.length - changes.length ? `; ${selected.length - changes.length} already ${STATUS_LABELS[target]}` : ""}${failed ? `; ${failed} failed` : ""}.`, kind: failed ? "error" : "success" };
    if (succeeded || selected.length !== changes.length) await refreshArticleTable(false);
    else refreshSelectionControls();
  }

  async function saveStatus(control) {
    const select = control.querySelector("select");
    const option = select.selectedOptions[0];
    const action = option.dataset.action;
    if (!action) return;
    const nextStatus = option.value;
    if (nextStatus === "approved" && control.dataset.current !== "approved") {
      select.value = control.dataset.current;
      control.querySelector(".media-save-state").outerHTML = `<span class="media-save-state" title="Saved/current" aria-label="Saved/current">💾</span>`;
      await openArticle(Number(control.dataset.id), "", "approved");
      return;
    }
    const button = control.querySelector("button"); button.disabled = true;
    try {
      await request(`articles/${control.dataset.id}/${action}`, { method: "POST", idempotent: "status" });
      await refreshArticleTable(false);
    } catch (error) {
      button.disabled = false;
      const prior = control.parentElement.querySelector(".media-message"); prior?.remove();
      control.parentElement.insertAdjacentHTML("beforeend", message(error.message, "error"));
    }
  }

  async function lookupUrl(value, admissionNotice = "") {
    const result = state.root.querySelector("[data-url-result]");
    result.innerHTML = message("Checking canonical Media identity…");
    const submittedUrl = String(value);
    try {
      const data = await request("articles/lookup", { method: "POST", body: { url: submittedUrl } });
      if (data.article) {
        result.innerHTML = `${admissionNotice ? message(admissionNotice, "success") : ""}${message(`Existing ${STATUS_LABELS[data.article.status] || data.article.status} article found.`, "success")}<button class="media-button" data-open-found>Open article</button>`;
        result.querySelector("[data-open-found]")?.addEventListener("click", () => void openArticle(data.article.id));
        return;
      }
      if (data.admission_hold) {
        showDeferredLookup(result, data.admission_hold, submittedUrl, admissionNotice);
        return;
      }
      const metadata = data.metadata || {};
      const proposedPublication = publicationDateInputs(metadata.published_at);
      if (data.can_add !== true) {
        const reason = data.metadata_error === "substack_public_article_unverified"
          ? "Media could not verify this exact public Substack article. Check the /p/ permalink and search again; no inbox content was fetched."
          : "Media has not confirmed this article is eligible for addition. Review the reported publisher or admission restriction.";
        result.innerHTML = `${message(reason, "error")}${metadataDiagnostics(data)}`;
        return;
      }
      const isSubstack = data.source?.is_substack_publication === true;
      const verifiedPublisher = isSubstack && metadata.publisher_attribution_source === "public_article_metadata"
        ? String(metadata.publisher || "") : "";
      const configuredPublisherHint = isSubstack && metadata.publisher_attribution_source === "configured_source"
        ? String(metadata.publisher || data.source?.configured_name_hint || "") :
          isSubstack ? String(data.source?.configured_name_hint || "") : "";
      const publicationName = isSubstack ? verifiedPublisher : metadata.publisher || data.source?.name || "";
      const publicationLabel = data.source?.is_substack_publication ? "Publication name" : "Publication";
      const publicationHelp = isSubstack && verifiedPublisher
          ? '<p class="media-subtext">Publication name verified from the public article metadata. If you replace it, confirm the name you independently verified.</p>'
          : isSubstack
            ? `<p class="media-subtext">The public article page did not verify a publication name. Enter the name you independently verified and confirm it below.${configuredPublisherHint ? " Configured source hint (not verified by this article page): " + esc(configuredPublisherHint) + "." : ""}</p>`
            : "";
      const showApproved = data.can_add_approved === true;
      const optionalMetadataNotice = data.metadata_error === "optional_image_deferred"
        ? message(metadataReason(data.metadata_error)) : "";
      const metadataDiagnosticHtml = data.metadata_error === "optional_image_deferred"
        ? metadataDiagnostics({ ...data, metadata_error: null }) : metadataDiagnostics(data);
      result.innerHTML = `${admissionNotice ? message(admissionNotice, "success") : ""}${message("Review the available metadata and supply any missing fields.", "success")}${optionalMetadataNotice}${metadataDiagnosticHtml}
        <form class="media-inline-form" data-add-manual data-verified-publisher="${esc(verifiedPublisher)}">
          <input type="hidden" name="url" value="${esc(data.original_url ?? submittedUrl)}">
          <div class="media-manual-fields">
            <label class="media-field media-field--grow"><span>Publisher title</span><input name="title" required maxlength="1000" value="${esc(metadata.title || "")}"></label>
            <label class="media-field"><span>${esc(publicationLabel)}</span><input name="publisher" required maxlength="200" value="${esc(publicationName)}"></label>
            <label class="media-field"><span>Author</span><input name="author" maxlength="500" value="${esc(metadata.author || "")}"></label>
            <label class="media-field"><span>Publication date</span><input name="publication_date" type="date" value="${esc(proposedPublication.date)}"></label>
            <label class="media-field"><span>Publication time (UTC, optional)</span><input name="publication_time" type="time" value="${esc(proposedPublication.time)}"></label>
          </div>
          <input type="hidden" name="preview_image_url" value="${esc(metadata.image_url || "")}">
          ${isSubstack ? '<label class="media-field" data-publication-name-confirmation hidden><span><input type="checkbox" name="confirm_publication_name"> I independently verified this Substack publication name.</span></label>' : ""}
          <div class="media-actions media-manual-actions">
            <button class="media-button" data-initial-status="pending">Add Pending</button>
            ${showApproved ? '<button class="media-button media-button--primary" data-initial-status="approved">Add Approved</button>' : ""}
          </div>
        </form>${publicationHelp}${!showApproved ? '<p class="media-subtext">Media does not currently report eligibility for initial approval; only Pending is available.</p>' : ""}<p class="media-subtext">Pending creates the article without approval; Approved creates it with Manual approval provenance. ${data.source?.will_create_disabled_definition ? "A conservative disabled publisher definition will also be created." : ""}</p>`;
      const manualForm = result.querySelector("[data-add-manual]");
      const updatePublicationConfirmation = () => {
        const confirmation = manualForm?.querySelector("[data-publication-name-confirmation]");
        if (!confirmation) return;
        const input = manualForm.elements.publisher;
        const confirmationInput = confirmation.querySelector("input");
        const currentName = input.value.trim();
        if (confirmationInput.checked && confirmationInput.dataset.confirmedName !== currentName) {
          confirmationInput.checked = false;
          delete confirmationInput.dataset.confirmedName;
        }
        const requiresOperatorName = !verifiedPublisher || input.value.trim() !== verifiedPublisher;
        confirmation.hidden = !requiresOperatorName;
        confirmationInput.required = requiresOperatorName;
        if (!requiresOperatorName) {
          confirmationInput.checked = false;
          delete confirmationInput.dataset.confirmedName;
        }
      };
      manualForm?.elements.publisher?.addEventListener("input", updatePublicationConfirmation);
      manualForm?.querySelector("[data-publication-name-confirmation] input")?.addEventListener("change", event => {
        if (event.currentTarget.checked) event.currentTarget.dataset.confirmedName = manualForm.elements.publisher.value.trim();
        else delete event.currentTarget.dataset.confirmedName;
      });
      updatePublicationConfirmation();
      manualForm?.addEventListener("submit", event => {
        event.preventDefault();
        if (event.submitter?.dataset.initialStatus === "approved" && !showApproved) return;
        void addManualArticle(event.currentTarget, result, event.submitter?.dataset.initialStatus, metadata, isSubstack);
      });
    } catch (error) {
      if (error.payload?.error === "substack_public_article_url_required") {
        result.innerHTML = `${message("Substack inbox URLs are private and cannot be fetched or used as article identity. Enter the public publication permalink and search again.", "error")}
          <form class="media-inline-form" data-public-substack-retry><label class="media-field media-field--grow"><span>Public Substack article URL</span><input name="url" type="url" required maxlength="2048" placeholder="https://publication.substack.com/p/article-slug"></label><button class="media-button media-button--primary">Search public article</button></form>`;
        result.querySelector("[data-public-substack-retry]")?.addEventListener("submit", event => {
          event.preventDefault(); void lookupUrl(new FormData(event.currentTarget).get("url"));
        });
      } else if (error.payload?.error === "substack_public_article_unverified") {
        result.innerHTML = message("Media could not verify this as the exact public Substack article. Check the public /p/ permalink and search again; no inbox content was fetched.", "error");
      } else result.innerHTML = message(error.message, "error");
    }
  }

  async function addManualArticle(form, result, initialStatus, metadata, isSubstack = false) {
    const detailSequence = articleDetailSequence;
    const values = new FormData(form);
    const publicationDate = String(values.get("publication_date") || "");
    const publicationTime = String(values.get("publication_time") || "");
    if (publicationTime && !publicationDate) {
      result.insertAdjacentHTML("afterbegin", message("Enter a publication date before adding a UTC time.", "error"));
      return;
    }
    const proposed = publicationDateInputs(metadata.published_at);
    const published = publicationDate === proposed.date && publicationTime === proposed.time
      ? metadata.published_at ?? null : publicationDate
      ? publicationTime ? new Date(`${publicationDate}T${publicationTime}:00.000Z`).toISOString()
        : publicationDate : null;
    const status = initialStatus === "approved" ? "approved" : "pending";
    try {
      const fingerprint = JSON.stringify([values.get("url"), status, values.get("title"), values.get("publisher"),
        values.get("author"), published, values.get("preview_image_url"), values.get("confirm_publication_name")]);
      const data = await request("articles", { method: "POST",
        idempotencyKey: retryableIdempotencyKey(form, "add", fingerprint), body: {
        url: values.get("url"), title: values.get("title"), publisher: values.get("publisher"),
        ...(isSubstack && values.get("confirm_publication_name") === "on" ? { confirm_publication_name: true } : {}),
        author: String(values.get("author") || "").trim() || null,
        published_at: published,
        preview_image_url: String(values.get("preview_image_url") || "").trim() || null,
        ...(metadata.compact_title && values.get("title") === metadata.title
          ? { publisher_display_title: metadata.compact_title } : {}),
        initial_status: status,
      } });
      clearRetryableIdempotencyKey(form);
      result.innerHTML = message(status === "approved"
        ? "Article added and approved with manual provenance."
        : "Article added as Pending.", "success");
      await renderArticles(false);
      if (detailSequence === articleDetailSequence) await openArticle(data.article.id);
    } catch (error) {
      if (error.payload?.admission_hold) showDeferredLookup(result, error.payload.admission_hold, String(values.get("url")));
      else if (error.payload?.error === "substack_public_article_url_required") {
        result.insertAdjacentHTML("afterbegin", message("Substack inbox URLs cannot be added. Enter and search the public publication permalink first.", "error"));
      } else if (error.payload?.error === "substack_publication_name_required") {
        result.insertAdjacentHTML("afterbegin", message("Enter the verified publication name. A Substack hostname or generic platform label cannot be used as the publication name.", "error"));
      } else if (error.payload?.error === "substack_publication_name_confirmation_required") {
        result.insertAdjacentHTML("afterbegin", message("Confirm that you independently verified the publication name before adding this article.", "error"));
      }
      else result.insertAdjacentHTML("afterbegin", message(error.message, "error"));
    }
  }

  function detailDialog() {
    let dialog = document.getElementById("media-article-detail");
    if (!dialog) {
      dialog = document.createElement("dialog");
      dialog.id = "media-article-detail";
      dialog.className = "media-detail";
      dialog.setAttribute("aria-labelledby", "media-article-detail-title");
      document.body.appendChild(dialog);
    }
    return dialog;
  }

  function hasLegacySubstackInboxIdentity(article) {
    return [article?.canonical_url, article?.original_url].some(value => {
      try {
        const url = new URL(String(value || ""));
        return url.protocol === "https:" && /(?:^|\.)substack\.com$/i.test(url.hostname) &&
          /^\/inbox\/post\/[1-9]\d*\/?$/.test(url.pathname);
      } catch (_error) { return false; }
    });
  }

  function blueskyDialog() {
    let dialog = document.getElementById("media-bluesky-settings");
    if (!dialog) { dialog = document.createElement("dialog"); dialog.id = "media-bluesky-settings"; dialog.className = "media-detail media-bluesky"; document.body.appendChild(dialog); }
    return dialog;
  }

  function blueskySettingsFrom(data) { return data?.settings || data?.bluesky || data || {}; }

  async function openBlueskySettings(notice = "") {
    const dialog = blueskyDialog();
    dialog.innerHTML = `<div class="media-detail__inner"><div class="media-loading">Loading Bluesky settings…</div></div>`;
    if (!dialog.open) dialog.showModal();
    try {
      const data = await request("bluesky/settings");
      const settings = blueskySettingsFrom(data);
      const template = settings.default_message_template ?? settings.default_message ?? "";
      const cooldownSeconds = Number(settings.cooldown_seconds);
      const cooldownMinutes = Number.isFinite(cooldownSeconds) ? cooldownSeconds / 60 : "";
      const minMinutes = Number(data?.constraints?.cooldown_minutes_min);
      const maxMinutes = Number(data?.constraints?.cooldown_minutes_max);
      const min = Number.isFinite(minMinutes) ? ` min="${minMinutes}"` : "";
      const max = Number.isFinite(maxMinutes) ? ` max="${maxMinutes}"` : "";
      dialog.innerHTML = `<form class="media-detail__inner" data-bluesky-form><div class="media-detail__header"><div><h3>Bluesky</h3><p>Account: <strong>@ukaq.co.uk</strong></p></div></div>${notice ? message(notice, "success") : ""}
        <label class="media-toggle"><input name="publishing_enabled" type="checkbox"${settings.publishing_enabled ? " checked" : ""}> <span>Publishing enabled</span></label>
        <label class="media-field"><span>Default message</span><textarea name="default_message_template" required>${esc(template)}</textarea></label>
        <div class="media-counter" data-template-count></div><p class="media-subtext">Available placeholders: <code>{publisher}</code> <code>{publisher_mention}</code></p>
        <section class="media-bluesky__preview"><h4>Example preview</h4><pre data-example-preview></pre><div class="media-counter" data-example-count></div><p class="media-subtext">Example only. Real titles and publisher details vary; Media validates and constructs the final post.</p></section>
        <label class="media-field media-bluesky__cooldown"><span>Post cooldown (minutes)</span><input name="cooldown_minutes" type="number" required step="1" value="${esc(cooldownMinutes)}"${min}${max}></label>
        <div data-bluesky-message></div><div class="media-actions media-bluesky__actions"><button type="button" class="media-button" data-cancel-bluesky>Cancel</button><button class="media-button media-button--primary" data-save-bluesky>Save</button></div></form>`;
      const form = dialog.querySelector("[data-bluesky-form]");
      const textarea = form.querySelector("textarea");
      const update = () => {
        const literalCount = graphemeCount(literalTemplate(textarea.value));
        const example = renderBlueskyExample(textarea.value);
        const unknown = unknownPlaceholders(textarea.value);
        form.querySelector("[data-template-count]").textContent = `${literalCount} / ${BLUESKY_TEMPLATE_LIMIT}`;
        form.querySelector("[data-example-preview]").textContent = example;
        form.querySelector("[data-example-count]").textContent = `${graphemeCount(example)} / ${BLUESKY_POST_LIMIT}`;
        form.querySelector("[data-save-bluesky]").disabled = literalCount > BLUESKY_TEMPLATE_LIMIT || unknown.length > 0;
        form.querySelector("[data-bluesky-message]").innerHTML = unknown.length ? message(`Unsupported placeholder: ${unknown.join(", ")}`, "error") : "";
      };
      textarea.addEventListener("input", update); update();
      form.querySelector("[data-cancel-bluesky]").addEventListener("click", () => dialog.close());
      form.addEventListener("submit", async event => {
        event.preventDefault();
        const output = form.querySelector("[data-bluesky-message]"); const save = form.querySelector("[data-save-bluesky]");
        const minutes = Number(form.elements.cooldown_minutes.value);
        if (!Number.isInteger(minutes)) { output.innerHTML = message("Cooldown must be a whole number of minutes.", "error"); return; }
        save.disabled = true; save.textContent = "Saving…";
        try {
          await request("bluesky/settings", { method: "PUT", idempotent: "bluesky-settings", body: {
            publishing_enabled: form.elements.publishing_enabled.checked,
            default_message_template: textarea.value,
            cooldown_minutes: minutes,
          } });
          await openBlueskySettings("Bluesky settings saved.");
        } catch (error) { save.disabled = false; save.textContent = "Save"; output.innerHTML = message(error.message, "error"); }
      });
    } catch (error) { dialog.innerHTML = `<div class="media-detail__inner"><h3>Bluesky</h3>${message(error.message, "error")}<div class="media-actions"><button class="media-button" onclick="this.closest('dialog').close()">Close</button></div></div>`; }
  }

  function facebookDialog() {
    let dialog = document.getElementById("media-facebook-settings");
    if (!dialog) { dialog = document.createElement("dialog"); dialog.id = "media-facebook-settings"; dialog.className = "media-detail media-social-settings"; document.body.appendChild(dialog); }
    return dialog;
  }

  function facebookSettingsFrom(data) { return data?.settings || data?.facebook || data || {}; }

  function boundedCode(value) { return value ? String(value).slice(0, 160) : "—"; }

  function facebookIdentityFingerprint(settings) {
    return JSON.stringify([settings.last_identity_checked_at, settings.last_identity_verified_at,
      settings.last_identity_observed_name, settings.last_identity_name_drift, settings.last_identity_error_code]);
  }

  async function pollFacebookIdentity(previousFingerprint) {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 1500));
      const data = await request("facebook/settings");
      const settings = facebookSettingsFrom(data);
      if (facebookIdentityFingerprint(settings) !== previousFingerprint) return data;
    }
    return null;
  }

  async function openFacebookSettings(notice = "", suppliedData = null) {
    const dialog = facebookDialog();
    dialog.innerHTML = `<div class="media-detail__inner"><div class="media-loading">Loading Facebook settings…</div></div>`;
    if (!dialog.open) dialog.showModal();
    try {
      const data = suppliedData || await request("facebook/settings");
      const settings = facebookSettingsFrom(data);
      const template = settings.default_message_template ?? settings.default_message ?? "";
      const cooldownMinutes = settings.cooldown_minutes ?? (Number.isFinite(Number(settings.cooldown_seconds)) ? Number(settings.cooldown_seconds) / 60 : "");
      const minMinutes = Number(data?.constraints?.cooldown_minutes_min);
      const maxMinutes = Number(data?.constraints?.cooldown_minutes_max);
      const cooldownBounds = `${Number.isFinite(minMinutes) ? ` min="${minMinutes}"` : ""}${Number.isFinite(maxMinutes) ? ` max="${maxMinutes}"` : ""}`;
      const drift = settings.last_identity_name_drift === true;
      const verified = Boolean(settings.last_identity_verified_at) && !settings.last_identity_error_code;
      dialog.innerHTML = `<form class="media-detail__inner" data-facebook-form><div class="media-detail__header"><div><h3>Facebook</h3><p>UK AQ - ukaq.co.uk</p></div><button type="button" class="media-button" data-close-facebook>Close</button></div>${notice ? message(notice, notice.includes("not updated") ? "" : "success") : ""}
        <div class="media-social-identity${drift ? " is-warning" : verified ? " is-verified" : ""}"><dl>
          <dt>Configured Page name</dt><dd>${esc(settings.configured_page_name ?? settings.page_name ?? "—")}</dd>
          <dt>Page ID</dt><dd>${esc(settings.page_id || "—")}</dd><dt>Graph API version</dt><dd>${esc(settings.graph_api_version || "—")}</dd>
          <dt>Identity</dt><dd>${verified ? "Verified" : "Not currently verified"}</dd><dt>Last identity checked</dt><dd>${esc(formatUtcDateTime(settings.last_identity_checked_at))}</dd>
          <dt>Last identity verified</dt><dd>${esc(formatUtcDateTime(settings.last_identity_verified_at))}</dd><dt>Observed Page name</dt><dd>${esc(settings.last_identity_observed_name || "—")}</dd>
          <dt>Page-name drift</dt><dd>${drift ? "Yes — configured and observed names differ" : "No"}</dd><dt>Identity error</dt><dd>${esc(boundedCode(settings.last_identity_error_code))}</dd>
          <dt>Last successful post</dt><dd>${esc(formatUtcDateTime(settings.last_successful_post_at))}</dd></dl></div>
        <label class="media-toggle"><input name="publishing_enabled" type="checkbox"${settings.publishing_enabled ? " checked" : ""}> <span>Publishing enabled</span></label>
        <label class="media-field"><span>Default message template</span><textarea name="default_message_template" required>${esc(template)}</textarea></label>
        <p class="media-subtext">Available placeholder: <code>{publisher}</code>. The Page token is held only by the Media service and is never displayed or requested here.</p>
        <section class="media-social-settings__preview"><h4>Example preview</h4><pre data-facebook-preview></pre><p class="media-subtext">The original publisher headline is prepended by Media. The canonical publisher article URL is supplied separately as the Facebook link.</p></section>
        <label class="media-field media-social-settings__cooldown"><span>Post cooldown (minutes)</span><input name="cooldown_minutes" type="number" required step="1" value="${esc(cooldownMinutes)}"${cooldownBounds}></label>
        <div data-facebook-message></div><div class="media-actions media-social-settings__actions"><button type="button" class="media-button" data-check-facebook>Check connection</button><button type="button" class="media-button" data-cancel-facebook>Cancel</button><button class="media-button media-button--primary" data-save-facebook>Save settings</button></div></form>`;
      const form = dialog.querySelector("[data-facebook-form]");
      const textarea = form.querySelector("textarea");
      const update = () => {
        const unknown = [...String(textarea.value).matchAll(/\{[^{}]+\}/g)].map(match => match[0]).filter(token => !FACEBOOK_PLACEHOLDERS.includes(token));
        form.querySelector("[data-facebook-preview]").textContent = renderFacebookExample(textarea.value);
        form.querySelector("[data-save-facebook]").disabled = unknown.length > 0;
        form.querySelector("[data-facebook-message]").innerHTML = unknown.length ? message(`Unsupported placeholder: ${unknown.join(", ")}`, "error") : "";
      };
      textarea.addEventListener("input", update); update();
      form.querySelector("[data-close-facebook]").addEventListener("click", () => dialog.close());
      form.querySelector("[data-cancel-facebook]").addEventListener("click", () => dialog.close());
      form.querySelector("[data-check-facebook]").addEventListener("click", async event => {
        const button = event.currentTarget; const output = form.querySelector("[data-facebook-message]");
        button.disabled = true; button.textContent = "Requesting…";
        try {
          const fingerprint = facebookIdentityFingerprint(settings);
          await request("facebook/connection-check", { method: "POST", idempotent: "facebook-connection-check" });
          output.innerHTML = message("Connection check accepted. Waiting for the queued identity result…");
          const updated = await pollFacebookIdentity(fingerprint);
          await openFacebookSettings(updated ? "Connection check result updated." : "Connection check requested; status not updated yet.", updated);
        } catch (error) { button.disabled = false; button.textContent = "Check connection"; output.innerHTML = message(error.message, "error"); }
      });
      form.addEventListener("submit", async event => {
        event.preventDefault(); const output = form.querySelector("[data-facebook-message]"); const save = form.querySelector("[data-save-facebook]");
        const minutes = Number(form.elements.cooldown_minutes.value);
        if (!Number.isInteger(minutes)) { output.innerHTML = message("Cooldown must be a whole number of minutes.", "error"); return; }
        save.disabled = true; save.textContent = "Saving…";
        try {
          await request("facebook/settings", { method: "PUT", idempotent: "facebook-settings", body: {
            publishing_enabled: form.elements.publishing_enabled.checked,
            default_message_template: textarea.value,
            cooldown_minutes: minutes,
          } });
          await openFacebookSettings("Facebook settings saved.");
        } catch (error) { save.disabled = false; save.textContent = "Save settings"; output.innerHTML = message(error.message, "error"); }
      });
    } catch (error) { dialog.innerHTML = `<div class="media-detail__inner"><h3>Facebook</h3>${message(error.message, "error")}<div class="media-actions"><button class="media-button" onclick="this.closest('dialog').close()">Close</button></div></div>`; }
  }

  async function openThreadsSettings(notice = "") {
    let dialog = document.getElementById("media-threads-settings");
    if (!dialog) {
      dialog = document.createElement("dialog"); dialog.id = "media-threads-settings";
      dialog.className = "media-detail media-social-settings"; document.body.appendChild(dialog);
    }
    state.root.querySelectorAll("[data-social-group]").forEach(clearSocialSelection);
    refreshSelectionControls();
    dialog.innerHTML = `<div class="media-detail__inner"><div class="media-loading">Loading Threads settings…</div></div>`;
    if (!dialog.open) dialog.showModal();
    try {
      const data = await request("threads/settings");
      const settings = data.settings;
      if (!settings) throw new Error("Threads settings are unavailable. The Media Stage 1 backend is required.");
      const verified = Boolean(settings.last_identity_verified_at && !settings.last_identity_error_code
        && settings.last_identity_user_id === data.expected_user_id
        && settings.last_identity_username === data.expected_username);
      const canEnable = verified && data.token_expiry_status !== "expired"
        && [null, "threads_manual_publishing_disabled"].includes(data.unavailable_reason);
      const manualEnabled = settings.manual_publishing_enabled === true;
      const automaticEnabled = settings.automatic_publishing_enabled === true;
      const captureActive = settings.capture_only_enabled === true || data.dispatch_hold_reason === "threads_capture_only";
      const remoteRequestsBlocked = captureActive || data.remote_requests_blocked === true;
      const unknownHeldCount = Number.isSafeInteger(data.held_publication_count) && data.held_publication_count > 0
        ? data.held_publication_count : 0;
      const unknownHold = data.dispatch_hold_reason === "unknown_remote_state" || unknownHeldCount > 0;
      // Stage 1 also returns automatic=false; only Stage 2 supplies this eligibility.
      const automaticSupported = typeof data.automatic_enablement_available === "boolean"
        && typeof settings.automatic_publishing_enabled === "boolean"
        && Object.hasOwn(settings, "activation_event_id");
      const canEnableAutomatic = automaticSupported && data.automatic_enablement_available === true && !remoteRequestsBlocked;
      const countLabel = value => Number.isSafeInteger(value) && value >= 0 ? String(value) : "—";
      const activationLabel = automaticSupported
        ? settings.activation_event_id === null ? "Not activated" : countLabel(settings.activation_event_id)
        : "Unavailable — Media Stage 2 backend required";
      const automaticUnavailable = automaticSupported
        ? directPublishUnavailableMessage("Automatic Threads", data.automatic_unavailable_reason)
        : "Automatic Threads publishing is unavailable. The Media Stage 2 settings API is required.";
      const expiryLabel = ({ unknown_rotation_required: "Unknown — secure rotation required",
        expired: "Expired", expiring_soon: "Expiring within seven days",
        operator_reported: "Operator-reported expiry" })[data.token_expiry_status] || "Unknown";
      dialog.innerHTML = `<form class="media-detail__inner" data-threads-form><div class="media-detail__header"><h3>Threads</h3><button type="button" class="media-button" data-close-threads>Close</button></div>${notice ? message(notice, "success") : ""}
        <div class="media-social-identity ${verified ? "is-verified" : "is-warning"}"><dl>
        <dt>Expected account</dt><dd>${esc(data.expected_username ? `@${data.expected_username}` : "Not configured")}</dd>
        <dt>Expected user ID</dt><dd>${esc(data.expected_user_id || "Not configured")}</dd>
        <dt>Connection</dt><dd>${verified ? "Account verified" : "Not currently verified"}</dd>
        <dt>Last checked</dt><dd>${esc(formatUtcDateTime(settings.last_identity_checked_at))}</dd>
        <dt>Last verified</dt><dd>${esc(formatUtcDateTime(settings.last_identity_verified_at))}</dd>
        <dt>Observed account</dt><dd>${esc(settings.last_identity_username || "—")}</dd>
        <dt>Connection error</dt><dd>${esc(boundedCode(settings.last_identity_error_code))}</dd>
        <dt>Token expiry</dt><dd>${esc(expiryLabel)}${data.token_expires_at ? ` · ${esc(formatUtcDateTime(data.token_expires_at))}` : ""}</dd>
        <dt>Last successful post</dt><dd>${esc(formatUtcDateTime(settings.last_successful_post_at))}</dd>
        <dt>Automatic activation event</dt><dd>${esc(activationLabel)}</dd>
        <dt>Automatic events processed through</dt><dd>${esc(countLabel(settings.automatic_events_through_id))}</dd>
        ${typeof settings.capture_only_enabled === "boolean" ? `<dt>Capture-only</dt><dd>${captureActive ? "Active" : "Off"} · operator-controlled through Media API</dd>
        <dt>Captured intents</dt><dd>${esc(countLabel(data.capture_only_intent_count))}</dd>
        <dt>Outstanding capture events</dt><dd>${esc(countLabel(data.capture_only_events_pending_count))}</dd>
        <dt>Threads API request block</dt><dd>${remoteRequestsBlocked ? "Active" : "Off"}</dd>` : ""}
        <dt>Dispatch hold</dt><dd>${data.dispatch_held === true ? "Held" : data.dispatch_held === false ? "Not held" : "Unavailable"}${data.dispatch_hold_reason ? ` · ${esc(boundedCode(data.dispatch_hold_reason))}` : ""}</dd></dl></div>
        ${data.manual_publishing_available ? message("Manual Threads publishing is available.", "success") : message(directPublishUnavailableMessage("Threads", data.unavailable_reason))}
        ${captureActive ? message("Capture-only active: no Threads API requests permitted. Captured intents are not remote posts. Capture-only activation and deactivation are controlled through the authenticated Media API.") : ""}
        ${data.capture_only_enablement_available === false ? message(`Capture-only activation is unavailable. ${data.capture_only_unavailable_reason ? directPublishUnavailableMessage("Threads capture-only", data.capture_only_unavailable_reason) : "Refresh Media status for the current reason."}`) : ""}
        ${unknownHold ? message(`${unknownHeldCount > 0 ? `${unknownHeldCount} unknown Threads outcome(s) hold dispatch.` : "An unknown Threads outcome holds dispatch."} The operator must reconcile them through Media before publishing resumes.`, "error") : ""}
        ${data.dispatch_held && !captureActive && !unknownHold ? message(`Threads dispatch is held. Reason: ${boundedCode(data.dispatch_hold_reason)}. Review Media status before resuming.`, "error") : ""}
        <label class="media-toggle"><input name="manual_publishing_enabled" type="checkbox"${manualEnabled ? " checked" : ""}${!manualEnabled && !canEnable ? " disabled" : ""}> <span>Manual publishing enabled</span></label>
        <p class="media-subtext">Disabling manual publishing preserves queued work. Re-enabling may resume eligible requests. A verified account is required to enable it.</p>
        <label class="media-toggle"><input name="automatic_publishing_enabled" type="checkbox" aria-describedby="media-threads-automatic-explanation"${automaticEnabled ? " checked" : ""}${remoteRequestsBlocked || (!automaticEnabled && !canEnableAutomatic) ? " disabled" : ""}> <span>Automatic publishing enabled</span></label>
        <p class="media-subtext" id="media-threads-automatic-explanation">Only new genuine automatic approvals after first activation generate automatic Threads publication requests. There is no historical backfill. Disabling automatic publishing preserves queued history; re-enabling may resume eligible queued requests after that watermark. Manual publishing is controlled separately.</p>
        ${remoteRequestsBlocked ? message("The automatic publishing control is disabled while Media blocks Threads API requests. Capture-only does not enable remote automatic publishing; the stored automatic setting is preserved.") : data.automatic_publishing_available === true && automaticSupported ? message("Automatic Threads publishing is available.", "success") : message(automaticUnavailable)}
        ${automaticSupported && !canEnableAutomatic && !remoteRequestsBlocked ? message(`Automatic enablement unavailable. ${directPublishUnavailableMessage("Automatic Threads", data.automatic_enablement_unavailable_reason)}`) : ""}
        <div data-threads-automatic-confirmation hidden><label class="media-toggle"><input name="acknowledge_future_auto_approvals" type="checkbox"> <span>I understand that enabling automatic publishing can post genuine future automatic approvals and resume eligible queued requests after the activation watermark.</span></label></div>
        ${automaticSupported ? `<p class="media-subtext">Automatic requests: ${esc(countLabel(data.automatic_queued_count))} queued · ${esc(countLabel(data.automatic_paused_count))} paused · ${esc(countLabel(data.automatic_blocked_count))} blocked/failed. Manual queued: ${esc(countLabel(data.manual_queued_count))}. Automatic events awaiting processing: ${esc(countLabel(data.automatic_events_pending_count))}.</p>` : ""}
        ${data.automatic_intent_held || settings.automatic_intent_error_code ? message(`Automatic intent creation is held. Error: ${boundedCode(settings.automatic_intent_error_code)}. Approval event: ${countLabel(settings.automatic_intent_error_event_id)}. Review Media status before resuming.`, "error") : ""}
        <label class="media-field media-social-settings__cooldown"><span>Post cooldown (minutes)</span><input name="cooldown_minutes" type="number" required min="1" max="1440" step="1" value="${esc(settings.cooldown_minutes)}"></label>
        <p class="media-subtext">Credentials and secure rotation are managed outside the dashboard. Threads posts use the original publisher headline, attribution and canonical publisher link.</p>
        <div data-threads-message></div><div class="media-actions media-social-settings__actions"><button type="button" class="media-button" data-check-threads>Check connection</button><button type="button" class="media-button" data-refresh-threads>Refresh status</button><button class="media-button media-button--primary" data-save-threads>Save settings</button></div></form>`;
      const form = dialog.querySelector("[data-threads-form]");
      const automatic = form.elements.automatic_publishing_enabled;
      const acknowledgement = form.elements.acknowledge_future_auto_approvals;
      automatic.addEventListener("change", () => {
        const enabling = automatic.checked && !automaticEnabled && !remoteRequestsBlocked;
        form.querySelector("[data-threads-automatic-confirmation]").hidden = !enabling;
        acknowledgement.checked = false;
        acknowledgement.required = enabling;
      });
      form.querySelector("[data-close-threads]").addEventListener("click", () => dialog.close());
      form.querySelector("[data-refresh-threads]").addEventListener("click", () => void openThreadsSettings());
      form.querySelector("[data-check-threads]").addEventListener("click", async event => {
        const button = event.currentTarget; const output = form.querySelector("[data-threads-message]");
        button.disabled = true;
        try {
          await request("threads/connection-check", { method: "POST", idempotent: "threads-check", body: {} });
          output.innerHTML = message("Read-only connection check queued. Use Refresh status to see its result.");
        } catch (error) { output.innerHTML = message(error.message, "error"); }
        finally { button.disabled = false; }
      });
      form.addEventListener("submit", async event => {
        event.preventDefault();
        const save = form.querySelector("[data-save-threads]"); const output = form.querySelector("[data-threads-message]");
        const minutes = Number(form.elements.cooldown_minutes.value);
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
          output.innerHTML = message("Cooldown must be a whole number from 1 to 1440 minutes.", "error"); return;
        }
        const body = {};
        if (form.elements.manual_publishing_enabled.checked !== manualEnabled) {
          body.manual_publishing_enabled = form.elements.manual_publishing_enabled.checked;
        }
        if (minutes !== Number(settings.cooldown_minutes)) body.cooldown_minutes = minutes;
        if (automatic.checked !== automaticEnabled) {
          if (remoteRequestsBlocked) {
            output.innerHTML = message("The automatic publishing setting cannot be changed while Media blocks Threads API requests.", "error"); return;
          }
          if (!automaticSupported) {
            output.innerHTML = message("The Media Stage 2 settings API is required for automatic publishing.", "error"); return;
          }
          if (automatic.checked && (!canEnableAutomatic || !acknowledgement.checked)) {
            output.innerHTML = message("Automatic enablement requires current eligibility and acknowledgement of future automatic posts.", "error"); return;
          }
          body.automatic_publishing_enabled = automatic.checked;
          if (automatic.checked) body.acknowledge_future_auto_approvals = true;
        }
        if (!Object.keys(body).length) { output.innerHTML = message("No settings changed."); return; }
        // Preserve the known Stage 1 manual API during a staged backend rollout.
        // Stage 2 receives only changed values, preserving concurrent untouched settings.
        if (!automaticSupported) {
          body.manual_publishing_enabled = form.elements.manual_publishing_enabled.checked;
          body.cooldown_minutes = minutes;
        }
        save.disabled = true;
        try {
          await request("threads/settings", { method: "PUT", idempotent: "threads-settings", body });
          await refreshArticleTable(false);
          await openThreadsSettings("Threads settings saved.");
        } catch (error) { save.disabled = false; output.innerHTML = message(error.message, "error"); }
      });
    } catch (error) {
      dialog.innerHTML = `<div class="media-detail__inner"><h3>Threads</h3>${message(error.message, "error")}<button class="media-button" data-close-threads>Close</button></div>`;
      dialog.querySelector("[data-close-threads]").addEventListener("click", () => dialog.close());
    }
  }

  function blueskyState(data, article) {
    const social = { ...(article || {}), ...(article?.bluesky || {}), ...(data?.bluesky || {}) };
    if ((social.publications || []).some(item => item.publication_reason === "auto_approved"
      && item.status === "blocked" && item.last_error_code === "thumbnail_pending")) {
      social.direct_publish_available = false;
      social.direct_publish_unavailable_reason = "publication_in_progress";
      social.manual_post_available = false;
      social.manual_post_unavailable_reason = "publication_in_progress";
    }
    return social;
  }

  function blueskyReasonLabel(reason) {
    return BLUESKY_REASON_LABELS[reason] || reason || "—";
  }

  function blueskyStatusLabel(item) {
    const error = item.last_error_code || item.error_code;
    if (item.status === "blocked" && error === "thumbnail_pending") return "Waiting for thumbnail";
    if (item.status === "blocked" && error === "operator_cancelled") return "Cancelled";
    return item.status_label || ({ queued: "Queued", posting: "Posting", posted: "Posted",
      failed: "Failed", blocked: "Blocked" })[item.status] || item.status || "—";
  }

  function blueskyHistoryHtml(data, article) {
    const bluesky = blueskyState(data, article); const publications = bluesky.publications || [];
    const rows = publications.map(item => {
      const href = item.post_url || (String(item.post_uri || "").startsWith("https://") ? item.post_uri : "");
      const post = href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">Open post ↗</a>` : esc(item.post_uri || "—");
      const reason = blueskyReasonLabel(item.publication_reason);
      const error = item.last_error_code || item.error_code;
      const detail = error === "thumbnail_pending" ? "Awaiting an eligible thumbnail"
        : error === "operator_cancelled" ? "Cancelled by operator" : error || "—";
      return `<tr><td>${esc(blueskyStatusLabel(item))}</td><td>${esc(reason)}</td><td>${esc(formatUtcDateTime(item.posted_at || item.updated_at || item.created_at))}</td><td>${esc(detail)}</td><td>${post}</td></tr>`;
    }).join("");
    const latestStatus = bluesky.latest_status_label || blueskyStatusLabel(publications[0] || {
      status: bluesky.latest_status, last_error_code: bluesky.latest_error_code });
    return `<section><h4>Bluesky publication</h4><div class="media-stats"><div class="media-stat"><strong>${esc(bluesky.post_count ?? 0)}</strong><span>Successful posts</span></div><div class="media-stat"><strong>${esc(bluesky.publication_count ?? publications.length)}</strong><span>Publication requests</span></div><div class="media-stat"><strong>${esc(latestStatus)}</strong><span>Latest status</span></div></div>${rows ? `<div class="media-table-wrap"><table class="media-table media-table--bluesky"><thead><tr><th>Status</th><th>Reason</th><th>Relevant time</th><th>Details</th><th>Post</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="media-subtext">No Bluesky publication history.</p>`}</section>`;
  }

  function facebookState(data, article) {
    return { ...(article || {}), ...(article?.facebook || {}), ...(data?.facebook || {}) };
  }

  function unavailableSocialOptions(reason) {
    return SOCIAL_DESTINATIONS.map(key => ({ key, available: false, explanation: reason }));
  }

  function socialOptionsHtml(options, context) {
    const explanation = context === "manual" ? "Optional: also publish when approving. Leave all unchecked for approval only."
      : context === "bulk" ? "Destinations apply to every selected article. Already-Approved articles require a destination for direct publishing." : "";
    return (explanation ? `<p class="media-subtext media-social-explanation">${explanation}</p>` : "")
      + options.map(({ key, available, explanation }) => `<div class="media-social-option"><label class="media-toggle"><input type="checkbox" data-social-destination="${key}"${available ? "" : " disabled"}${explanation ? ` aria-describedby="media-${key}-reason-${context}"` : ""}> <span>${SOCIAL_LABELS[key]}</span></label>${explanation ? `<p class="media-subtext" id="media-${key}-reason-${context}">${esc(explanation)}</p>` : ""}</div>`).join("")
      + `<label class="media-toggle"><input type="checkbox" data-social-all title="Select or clear all available destinations"${options.some(option => option.available) ? "" : " disabled"}> <span>All/None</span></label>`;
  }

  function socialSelectionHtml(context, options, hidden = false) {
    return `<div class="media-social-options" data-social-group data-${context}-social role="group" aria-label="Social publishing destinations"${hidden ? " hidden" : ""}>${socialOptionsHtml(options, context)}</div>`;
  }

  function syncSocialSelection(group) {
    if (!group) return;
    const inputs = [...group.querySelectorAll("[data-social-destination]")];
    inputs.filter(input => input.disabled).forEach(input => { input.checked = false; });
    const eligible = inputs.filter(input => !input.disabled);
    const selected = eligible.filter(input => input.checked).length;
    const master = group.querySelector("[data-social-all]");
    if (!master) return;
    master.disabled = eligible.length === 0;
    master.checked = selected > 0 && selected === eligible.length;
    master.indeterminate = selected > 0 && selected < eligible.length;
  }

  function clearSocialSelection(group) {
    group?.querySelectorAll("input").forEach(input => { input.checked = false; input.indeterminate = false; });
    syncSocialSelection(group);
  }

  function bindSocialSelection(group, onChange = () => {}) {
    if (!group) return;
    clearSocialSelection(group);
    group.addEventListener("change", event => {
      if (event.target.matches("[data-social-all]")) {
        group.querySelectorAll("[data-social-destination]").forEach(input => {
          input.checked = !input.disabled && event.target.checked;
        });
      }
      syncSocialSelection(group);
      onChange();
    });
  }

  function socialSelectionBody(group) {
    // Only the three backend flags are serialized. The master is UI-only.
    return Object.fromEntries(SOCIAL_DESTINATIONS.map(key => {
      const input = group?.querySelector(`[data-social-destination="${key}"]`);
      return [`post_to_${key}`, Boolean(input?.checked && !input.disabled)];
    }));
  }

  function hasSocialSelection(group) { return Object.values(socialSelectionBody(group)).some(Boolean); }

  function clearBulkSocialSelection() {
    state.root.querySelectorAll("[data-social-group]").forEach(clearSocialSelection);
    refreshSelectionControls();
  }

  function articleSocialOptions(data, article, facebookData, direct = false) {
    return SOCIAL_DESTINATIONS.map(key => {
      const social = key === "bluesky" ? blueskyState(data, article)
        : key === "facebook" ? facebookState(data, article) : data?.threads || article?.threads || {};
      let available = social[direct ? "direct_publish_available" : "manual_post_available"] === true;
      let reason = social[direct ? "direct_publish_unavailable_reason" : "manual_post_unavailable_reason"];
      if (key === "threads" && !data?.threads && !article?.threads) reason = "threads_state_unavailable";
      // The current Facebook manual DTO has no availability flag; its independent
      // settings gate remains authoritative and has no Bluesky image dependency.
      if (!direct && key === "facebook") {
        available = facebookData !== null && facebookSettingsFrom(facebookData).publishing_enabled === true;
        reason = facebookData === null ? "facebook_settings_unavailable" : "facebook_publishing_disabled";
      }
      return { key, available, explanation: available ? "" : directPublishUnavailableMessage(SOCIAL_LABELS[key], reason) };
    });
  }

  async function loadBulkSocialEligibility(group, articles, sequence) {
    const isCurrent = () => group.isConnected && group.dataset.eligibilitySequence === String(sequence);
    if (!isCurrent()) return;
    const allApproved = articles.every(article => article.status === "approved");
    let options;
    if (articles.length > MAX_BATCH_SELECTION) {
      options = unavailableSocialOptions(`Select at most ${MAX_BATCH_SELECTION} articles.`);
    } else if (!allApproved && articles.some(article => article.status === "approved")) {
      options = unavailableSocialOptions("For social publishing, select either only already-Approved articles or only articles moving to Approved.");
    } else {
      try {
        const facebookData = allApproved ? null : await request("facebook/settings").catch(() => null);
        if (!isCurrent()) return;
        const details = new Array(articles.length);
        let next = 0;
        // Bound both the selected set and concurrent detail reads. No whole-table fetch.
        await Promise.all(Array.from({ length: Math.min(5, articles.length) }, async () => {
          while (next < articles.length && isCurrent()) {
            const index = next++;
            details[index] = await request(`articles/${articles[index].id}`);
          }
        }));
        if (!isCurrent()) return;
        const perArticle = details.map((data, index) => ({ id: articles[index].id,
          options: articleSocialOptions(data, data.article, facebookData, allApproved) }));
        options = SOCIAL_DESTINATIONS.map(key => {
          const failed = perArticle.find(item => !item.options.find(option => option.key === key).available);
          return { key, available: !failed, explanation: failed
            ? `Article ${failed.id}: ${failed.options.find(option => option.key === key).explanation}` : "" };
        });
      } catch (error) {
        options = unavailableSocialOptions(`Social eligibility unavailable. ${error.message}`);
      }
    }
    // A late response must never restore consent or eligibility for a different action.
    if (!isCurrent()) return;
    group.innerHTML = socialOptionsHtml(options, "bulk");
    clearSocialSelection(group);
    refreshSelectionControls();
  }

  function socialReasonLabel(reason) { return BLUESKY_REASON_LABELS[reason] || reason || "—"; }

  function directPublishUnavailableMessage(platform, reason) {
    const messages = {
      thumbnail_missing: "Bluesky posting unavailable because no eligible thumbnail is available.",
      publication_in_progress: platform === "Bluesky"
        ? "A Bluesky publication is already waiting for a thumbnail, queued or in progress."
        : "A publication is already queued or in progress.",
      unknown_remote_state: `${platform} publication state is unknown and is held for operator review to prevent a possible duplicate post.`,
      facebook_publishing_disabled: "Facebook publishing is disabled.",
      facebook_settings_unavailable: "Facebook settings are unavailable; refresh before selecting Facebook.",
      threads_not_configured: "Threads is not configured in this environment.",
      threads_settings_missing: "Threads settings are unavailable.",
      threads_state_unavailable: "Threads state is unavailable. The Media Stage 1 backend is required.",
      threads_manual_publishing_disabled: "Manual Threads publishing is disabled.",
      threads_automatic_publishing_disabled: "Automatic Threads publishing is disabled.",
      threads_capture_only: "Capture-only is active. No Threads API requests are permitted.",
      threads_capture_activation_busy: "A Threads provider request or posting job is still active. Capture-only activation must wait for it to settle.",
      threads_token_expiry_required: "Automatic Threads publishing requires a known future credential expiry. Secure operator configuration is required.",
      threads_identity_not_verified: "The configured Threads account has not been verified.",
      threads_identity_configuration_invalid: "Threads account configuration is incomplete or invalid.",
      threads_expiry_configuration_invalid: "Threads token expiry configuration is invalid.",
      threads_token_expired: "The Threads credential has expired; operator re-authorisation is required.",
      threads_token_missing: "The Media service has no Threads credential; operator configuration is required.",
      article_not_approved: "Direct publishing is only available for Approved articles.",
    };
    return messages[reason] || `${platform} publishing is unavailable.${reason ? ` Reason: ${boundedCode(reason)}.` : " Refresh to check availability."}`;
  }

  function directPublishHtml(data, article) {
    if (article.status !== "approved") return "";
    return `<section><h4>Direct social publishing</h4><p class="media-subtext">Queue a deliberate post or repost without changing this article’s Approved status.</p>${socialSelectionHtml("direct", articleSocialOptions(data, article, null, true))}<div class="media-actions"><button type="button" class="media-button media-button--primary" data-direct-publish disabled>Publish selected</button></div><div data-direct-publish-message></div></section>`;
  }

  function facebookStatusLabel(item) {
    if (item.status === "blocked" && item.last_error_code === "article_not_approved") return "Not sent: article not approved";
    if (item.status === "queued" && item.next_attempt_at) return "Retry scheduled";
    return ({ queued: "Queued", posting: "Posting", posted: "Posted", failed: "Failed", blocked: "Blocked",
      unknown_remote_state: "Unknown remote state — held for operator review" })[item.status] || item.status || "—";
  }

  function facebookHistoryHtml(data, article) {
    const facebook = facebookState(data, article); const publications = facebook.publications || [];
    const rows = publications.map(item => {
      const permalink = item.facebook_permalink_url
        ? `<a href="${esc(item.facebook_permalink_url)}" target="_blank" rel="noopener noreferrer">Open post ↗</a>` : "—";
      const remoteId = item.facebook_post_id ? `<code>${esc(item.facebook_post_id)}</code>` : "—";
      const relevantTime = item.posted_at || item.next_attempt_at || item.last_attempted_at || item.updated_at || item.created_at;
      const held = item.status === "unknown_remote_state" ? " media-publication-state--held" : "";
      return `<tr class="media-publication-state--${esc(item.status || "unknown")}${held}"><td>${esc(facebookStatusLabel(item))}</td><td>${esc(socialReasonLabel(item.publication_reason))}</td><td>${esc(item.attempt_count ?? 0)}</td><td>${esc(formatUtcDateTime(relevantTime))}</td><td>${esc(boundedCode(item.last_error_code || item.error_code))}</td><td>${remoteId}</td><td>${permalink}</td><td>${esc(item.reconciliation_method || "—")}</td></tr>`;
    }).join("");
    return `<section><h4>Facebook publication</h4><div class="media-stats"><div class="media-stat"><strong>${esc(facebook.post_count ?? facebook.successful_post_count ?? 0)}</strong><span>Successful posts</span></div><div class="media-stat"><strong>${esc(facebook.publication_count ?? publications.length)}</strong><span>Publication requests</span></div><div class="media-stat"><strong>${esc(facebookStatusLabel({ status: facebook.latest_status, last_error_code: publications[0]?.last_error_code }))}</strong><span>Latest status</span></div></div>${rows ? `<div class="media-table-wrap"><table class="media-table media-table--facebook"><thead><tr><th>Status</th><th>Reason</th><th>Attempts</th><th>Relevant time</th><th>Error code</th><th>Facebook post ID</th><th>Post</th><th>Reconciliation</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="media-subtext">No Facebook publication history.</p>`}</section>`;
  }

  function threadsPostUrl(value) {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password
        && ["threads.net", "www.threads.net", "threads.com", "www.threads.com"].includes(url.hostname) ? url.href : "";
    } catch { return ""; }
  }

  function threadsHistoryHtml(data) {
    const threads = data.threads || {};
    const publications = threads.publications || [];
    const latestStatus = publications[0]?.capture_only === 1 ? "Captured, not published"
      : facebookStatusLabel({ status: threads.latest_status });
    const capturedCount = Number.isSafeInteger(threads.capture_only_count) && threads.capture_only_count >= 0
      ? threads.capture_only_count : "—";
    const rows = publications.map(item => {
      const captured = item.capture_only === 1;
      const href = captured ? "" : threadsPostUrl(item.threads_permalink_url);
      const status = captured ? "Captured, not published"
        : item.last_error_code === "operator_cancelled" ? "Cancelled" : facebookStatusLabel(item);
      const time = item.posted_at || item.next_attempt_at || item.last_attempted_at || item.updated_at || item.created_at;
      const reason = item.publication_reason === "auto_approved" ? "Automatic approval" : socialReasonLabel(item.publication_reason);
      const eventId = Number.isSafeInteger(item.approval_event_id) && item.approval_event_id > 0 ? item.approval_event_id : "—";
      return `<tr${!captured && item.status === "unknown_remote_state" ? ' class="media-publication-state--held"' : ""}><td>${esc(status)}</td><td>${esc(reason)}</td><td>${esc(eventId)}</td><td>${esc(item.attempt_count ?? 0)}</td><td>${esc(formatUtcDateTime(time))}</td><td>${esc(boundedCode(item.last_error_code))}</td><td>${esc(captured ? "—" : boundedCode(item.threads_container_id))}</td><td>${esc(captured ? "—" : boundedCode(item.threads_post_id))}</td><td>${href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">Open post ↗</a>` : "—"}</td></tr>`;
    }).join("");
    return `<section><h4>Threads publication</h4><div class="media-stats"><div class="media-stat"><strong>${esc(threads.post_count ?? 0)}</strong><span>Successful posts</span></div><div class="media-stat"><strong>${esc(threads.publication_count ?? 0)}</strong><span>Publication requests</span></div><div class="media-stat"><strong>${esc(capturedCount)}</strong><span>Captured intents</span></div><div class="media-stat"><strong>${esc(latestStatus)}</strong><span>Latest status</span></div></div>${data.threads ? "" : message("Threads state is unavailable. The Media Stage 1 backend is required.")}${Number(threads.unknown_count) > 0 ? message("Threads has an unknown remote outcome. Automatic retries are held; the operator must reconcile it through Media before posting again.", "error") : ""}${rows ? `<p class="media-subtext">Most recent ${publications.length} Threads requests, including automatic approvals and manual requests. Captured intents are not included in successful remote posts and never have post links. A container alone is not a published post. Other links appear only when supplied by Media.</p><div class="media-table-wrap"><table class="media-table media-table--threads"><thead><tr><th>Status</th><th>Reason</th><th>Approval event</th><th>Attempts</th><th>Relevant time</th><th>Error code</th><th>Container ID</th><th>Post ID</th><th>Post</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="media-subtext">No Threads publication history.</p>`}</section>`;
  }

  function localCopyEvidenceHtml(evidence) {
    return evidence?.permission_basis
      ? `<p><strong>Latest recorded local-copy permission/basis:</strong> ${esc(evidence.permission_basis)}<span class="media-subtext">Recorded ${esc(formatUtcDateTime(evidence.recorded_at))}</span></p>`
      : `<p class="media-subtext">No local-copy permission/basis evidence has been recorded through this workflow.</p>`;
  }

  function articleImagePolicyHtml(article) {
    const sourceAllowsLocalCopy = article.source_image_policy === "local_copy_permitted";
    const retainedWarning = article.image_policy === "local_copy_permitted"
      ? `<div class="media-message">Changing away from local_copy_permitted makes any retained image immediately ineligible for delivery and Bluesky. The R2 object is not automatically deleted.</div>` : "";
    return `<section><h4>Image policy</h4><p>Article: <strong>${esc(article.image_policy)}</strong> · Source: <strong>${esc(article.source_image_policy)}</strong></p>${retainedWarning}<form class="media-inline-form" data-article-image-policy><label class="media-field"><span>Article image policy</span><select name="image_policy"><option value="blocked"${article.image_policy === "blocked" ? " selected" : ""}>blocked</option><option value="remote_preview"${article.image_policy === "remote_preview" ? " selected" : ""}>remote_preview</option><option value="local_copy_permitted"${article.image_policy === "local_copy_permitted" ? " selected" : ""}${sourceAllowsLocalCopy ? "" : " disabled"}>local_copy_permitted</option></select></label><label class="media-toggle"><input name="confirm_local_copy_permitted" type="checkbox"> <span>I explicitly confirm that the recorded permission, licence or other right permits this article’s image to be retained locally.</span></label><button type="submit" class="media-button media-button--primary">Save image policy</button></form><p class="media-subtext">A retained image can be uploaded only after both source and article policies are local_copy_permitted.</p><div data-article-image-policy-message></div></section>`;
  }

  function remoteImageAcquisitionLabel(selection) {
    return ({ operator_confirmed_publisher_url: "Operator image identity confirmed", protected_clear: "Operator cleared and protected",
      automatic_selection_restored: "Automatic selection restored", publisher_metadata: "Publisher metadata",
      publisher_upload: "Publisher image copy uploaded", independent_upload: "Independent image with rights record" })[selection] || selection || "Publisher metadata";
  }

  function remoteImageValidationLabel(validation) {
    return ({ validation_not_recorded: "Validation not recorded",
      retrieved_and_validated: "Retrieved and validated",
      publisher_metadata_observed: "Publisher metadata observed",
      not_selected: "Not selected" })[validation] || validation || "Not selected";
  }

  function remoteImageControlsHtml(article) {
    const selection = article.publisher_image_selection || {};
    const currentUrl = article.og_image_url;
    const localCopy = article.image_policy === "local_copy_permitted" &&
      article.source_image_policy === "local_copy_permitted";
    const remotePreview = article.image_policy === "remote_preview" &&
      article.source_image_policy === "remote_preview";
    const restricted = article.source_retired_at || article.admission_hold;
    const manualSelectionAllowed = !restricted && (localCopy || remotePreview);
    const current = currentUrl
      ? `<a href="${esc(currentUrl)}" target="_blank" rel="noopener noreferrer">${esc(currentUrl)}</a>` : "No image URL selected.";
    const hasSelectedUpload = article.image_selection && article.image_selection.type !== "protected_clear";
    const restore = selection.protected && !article.source_retired_at && !article.admission_hold
      ? `<button type="button" class="media-button" data-restore-automatic-image>Restore automatic selection</button>` : "";
    const clear = !article.source_retired_at && !article.admission_hold && (article.source_key !== "the-guardian" || selection.protected) && (currentUrl || hasSelectedUpload || !selection.protected)
      ? `<button type="button" class="media-button media-button--danger" data-clear-publisher-image>Clear and protect</button>` : "";
    return `<section><h4>Image</h4>
      <dl><dt>Current URL</dt><dd class="media-image-url">${current}</dd>
        <dt>Hostname</dt><dd>${esc(selection.current_host || "—")}</dd>
        <dt>Provenance</dt><dd>${esc(remoteImageAcquisitionLabel(selection.acquisition))}</dd>
        <dt>Validation</dt><dd>${esc(remoteImageValidationLabel(selection.validation))}</dd>
        ${selection.protection_action ? `<dt>Protection action</dt><dd>${esc(remoteImageAcquisitionLabel(selection.protection_action))}</dd>` : ""}
        <dt>Protection</dt><dd>${selection.protected ? "Protected from automatic metadata selection" : "Automatic selection allowed"}</dd></dl>
      ${manualSelectionAllowed ? `<form class="media-inline-form" data-remote-image-selection>
        <label class="media-field media-field--grow"><span>Publisher image URL</span><input name="publisher_image_url" type="url" maxlength="2048" placeholder="https://" required></label>
        <label class="media-toggle"><input type="checkbox" name="confirm_article_image_and_rights" required>
          <span>I confirm this URL is the exact publisher asset for this article and that the selected policy permits the image use.</span></label>
        <button type="submit" class="media-button media-button--primary">Validate &amp; preview</button>
      </form>` : `<p>Publisher URL selection is unavailable under the current publisher restrictions, admission state or image policy.</p>`}
      <div data-remote-image-message aria-live="polite"></div>
      <div class="media-actions">${clear}${restore}</div>
      <p class="media-subtext">Saving a publisher URL protects it from metadata reload and repair. Restore automatic selection clears the saved choice and queues recovery where eligible.</p>
      <div data-remote-image-state-message aria-live="polite"></div>
    </section>`;
  }

  function revokeRemoteImagePreview(dialog) {
    for (const preview of dialog.querySelectorAll("[data-upload-preview][src]")) {
      URL.revokeObjectURL(preview.src); preview.removeAttribute("src");
    }
    const form = dialog.querySelector("[data-remote-image-selection]");
    const objectUrl = form?.dataset.previewObjectUrl;
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    if (form) delete form.dataset.previewObjectUrl;
  }

  function possibleDuplicateDetailHtml(possibleDuplicate) {
    if (!possibleDuplicate?.candidate) return "";
    const candidate = possibleDuplicate.candidate;
    const stateLabel = possibleDuplicate.active
      ? `<span class="media-possible-duplicate">Active hold</span>`
      : `<span class="media-possible-duplicate media-possible-duplicate--resolved">Resolved ${esc(possibleDuplicate.resolution || "")}</span>`;
    const resolution = possibleDuplicate.active ? ""
      : `<p class="media-subtext">Resolved ${esc(formatUtcDateTime(possibleDuplicate.resolved_at))}. Evidence is retained for audit.</p>`;
    return `<section class="media-possible-duplicate-detail"><h4>Possible duplicate ${stateLabel}</h4><p>${esc(possibleDuplicateReasonLabel(possibleDuplicate.reason_code))}</p><dl><dt>Candidate title</dt><dd>${esc(candidate.title || "—")}</dd><dt>Candidate URL</dt><dd>${candidate.canonical_url ? `<a href="${esc(candidate.canonical_url)}" target="_blank" rel="noopener noreferrer">${esc(candidate.canonical_url)} ↗</a>` : "—"}</dd><dt>Candidate status</dt><dd>${esc(STATUS_LABELS[candidate.status] || candidate.status || "—")}</dd><dt>Candidate published</dt><dd>${esc(formatPublishedDateTime(candidate.published_at))}</dd><dt>Candidate author</dt><dd>${esc(candidate.author || "—")}</dd></dl>${possibleDuplicate.active ? `<p class="media-subtext">Automatic approval is held. Approve or reject only through the normal Article Status control after review; social posting remains an explicit manual choice.</p>` : resolution}</section>`;
  }

  function localImageControlsHtml(article) {
    const uploadRestricted = article.source_key === "the-guardian" || article.source_retired_at || article.admission_hold;
    const publisherCopyAllowed = !uploadRestricted && article.image_policy === "local_copy_permitted" &&
      article.source_image_policy === "local_copy_permitted";
    const independentAllowed = !uploadRestricted && article.image_policy !== "blocked" &&
      article.source_image_policy !== "blocked";
    const retained = article.local_image;
    const selected = article.image_selection || null;
    const selectedSummary = selected?.type
      ? `<p><strong>${esc(selected.type.replaceAll("_", " "))}</strong>${selected.content_type ? ` · ${esc(selected.content_type)}` : ""}${selected.byte_size ? ` · ${esc(Number(selected.byte_size).toLocaleString("en-GB"))} bytes` : ""}${selected.source_image_url ? ` · ${esc(selected.source_image_url)}` : ""}${selected.selected_at ? ` · selected ${esc(formatUtcDateTime(selected.selected_at))}` : ""}</p>`
      : '<p>No operator-uploaded image is selected.</p>';
    const rights = selected?.rights || {};
    const originalType = selected?.original_type || selected?.type;
    const historical = ["domain_blocked", "identity_invalidated"].includes(selected?.type);
    const historicalNotice = historical
      ? `<p><strong>Historical selection evidence</strong> — ${esc(originalType?.replaceAll("_", " ") || "Uploaded image")}. Delivery is currently unavailable; review and explicitly revalidate rights to select an eligible image.</p><dl><dt>Recorded article</dt><dd>${esc(selected.provenance?.article || "—")}</dd><dt>Recorded publisher</dt><dd>${esc(selected.provenance?.publisher || "—")}</dd><dt>Recorded source</dt><dd>${esc(selected.provenance?.source_key || "—")}</dd></dl>`
      : "";
    const rightsSummary = originalType === "publisher_upload"
      ? `<p>Modified: ${selected.provenance?.modified === true ? "Yes" : selected.provenance?.modified === false ? "No" : "Not recorded"} · Origin: ${esc(selected.provenance?.origin_reference || selected.source_image_url || "—")}</p>`
      : originalType === "independent_upload"
      ? `<dl class="media-local-image-meta"><dt>Rights basis</dt><dd>${esc(rights.basis || "—")}</dd><dt>Origin</dt><dd>${esc(rights.origin_type || "—")}${rights.origin_reference ? ` · ${esc(rights.origin_reference)}` : ""}</dd><dt>Credit</dt><dd>${rights.credit ? esc(rights.credit) : rights.credit_required === true ? "Required" : rights.credit_required === false ? "Not required" : "Not recorded"}</dd><dt>Modified</dt><dd>${rights.modified === true ? "Yes" : rights.modified === false ? "No" : "Not recorded"}</dd><dt>Public website</dt><dd>${rights.permitted_uses?.public_website ? rights.credit_required === false ? "Permitted by recorded grant" : "Licensed; public delivery unavailable until attribution is resolved" : "Dashboard only"}</dd><dt>Social and email</dt><dd>Not granted</dd></dl>` : "";
    return `<section><h4>Uploaded image</h4>${selectedSummary}${historicalNotice}${rightsSummary}
      ${!publisherCopyAllowed ? "<p>Publisher upload requires matching local-copy permissions and eligible publisher status.</p>" : ""}
      ${!independentAllowed ? "<p>Independent uploads are unavailable under the current publisher restrictions, admission state or image policy.</p>" : ""}
      ${publisherCopyAllowed ? `<form class="media-inline-form" data-publisher-image-upload>
        <label class="media-field media-field--grow"><span>Publisher image file</span><input name="image" type="file" accept="image/jpeg,image/png,image/webp" required></label>
        <img data-upload-preview class="media-remote-image-preview" alt="Candidate image" hidden>
        <label class="media-field media-field--grow"><span>Publisher asset URL (optional)</span><input name="source_image_url" type="url" maxlength="2048" placeholder="https://"></label>
        <label class="media-field media-field--grow"><span>Asset origin (required if URL unknown)</span><input name="origin_reference" maxlength="1000"></label>
        <label class="media-toggle"><input name="modified" type="checkbox"><span>Image was cropped or modified and permission covers these changes.</span></label>
        <label class="media-toggle"><input name="confirm_article_image_and_rights" type="checkbox" required><span>I confirm the file is an image for this exact article and the source and article permissions allow a retained copy.</span></label>
        <button type="submit" class="media-button media-button--primary">${selected?.type === "publisher_upload" ? "Replace publisher image copy" : "Upload publisher image copy"}</button>
      </form><p class="media-subtext">JPEG, PNG or WebP · maximum 5 MiB. An image URL is optional, so upload works when the publisher provides no OG image.</p>` : ""}
      ${independentAllowed ? `<details><summary>Upload an independently owned or licensed image</summary>
        <form class="media-inline-form" data-independent-image-upload>
          <label class="media-field media-field--grow"><span>Image file</span><input name="image" type="file" accept="image/jpeg,image/png,image/webp" required></label>
          <img data-upload-preview class="media-remote-image-preview" alt="Candidate image" hidden>
          <label class="media-field media-field--grow"><span>Rights basis</span><input name="rights_basis" maxlength="1000" required placeholder="Ownership, licence or permission record"></label>
          <label class="media-field"><span>Origin / ownership</span><select name="origin_type" required><option value="">Choose…</option><option value="owned">Owned</option><option value="licensed">Licensed</option></select></label>
          <label class="media-field media-field--grow"><span>Source / licence reference (required for licensed images)</span><input name="origin_reference" maxlength="1000"></label>
          <label class="media-field"><span>Attribution required?</span><select name="credit_required" required><option value="">Choose Yes or No</option><option value="yes">Yes</option><option value="no">No</option></select></label>
          <label class="media-field media-field--grow"><span>Credit / attribution</span><input name="credit" maxlength="500"></label>
          <label class="media-toggle"><input name="modified" type="checkbox"><span>This file was cropped, edited or otherwise modified and the grant covers the changes</span></label>
          <label class="media-toggle"><input name="public_website_use" type="checkbox"><span>The grant explicitly permits public UK AQ website display</span></label>
          <label class="media-toggle"><input name="confirm_article_image_and_rights" type="checkbox" required><span>I confirm this is an independent image grant for this article; it does not grant social or email use.</span></label>
          <button type="submit" class="media-button media-button--primary">${selected?.type === "independent_upload" ? "Replace independent image" : "Upload independent image"}</button>
        </form><p class="media-subtext">JPEG, PNG or WebP · maximum 5 MiB. Public website delivery remains off unless explicitly selected; social and email use are never enabled here.</p>
      </details>` : ""}
      ${retained?.exists ? `<div class="media-local-image-meta"><p>Legacy retained publisher copy: ${esc(retained.content_type)} · ${esc(Number(retained.byte_size || 0).toLocaleString("en-GB"))} bytes · ${esc(formatUtcDateTime(retained.stored_at))}</p><button type="button" class="media-button media-button--danger" data-remove-local-image>Clear and protect image</button></div>` : ""}
      <div data-image-selection-message aria-live="polite"></div>
    </section>`;
  }

  async function openArticle(id, notice = "", selectedStatus = "", refreshedDetail = null) {
    const sequence = ++articleDetailSequence;
    clearBulkSocialSelection();
    const dialog = detailDialog();
    revokeRemoteImagePreview(dialog);
    dialog.innerHTML = `<div class="media-detail__inner"><div class="media-detail__header"><h3 id="media-article-detail-title">Loading article…</h3><button type="button" class="media-button" data-close-detail>Close</button></div></div>`;
    const loadingClose = dialog.querySelector("[data-close-detail]");
    loadingClose.addEventListener("click", () => dialog.close());
    if (!dialog.open) dialog.showModal();
    else loadingClose.focus({ preventScroll: true });
    try {
      const [data, facebookData] = await Promise.all([
        refreshedDetail?.data ?? request(`articles/${id}`),
        refreshedDetail ? refreshedDetail.facebookData : request("facebook/settings").catch(() => null),
      ]);
      if (!dialog.open || sequence !== articleDetailSequence) return;
      const article = data.article;
      const guardianRouteKeys = data.guardian_rss_route_keys || [];
      const publicationInputs = publicationDateInputs(article.published_at);
      const imageUrl = articleImageUrl(article);
      const imageState = articleImageState(article);
      const remoteImageControls = remoteImageControlsHtml(article);
      const localImageControls = localImageControlsHtml(article);
      const restoreCloseFocus = document.activeElement === loadingClose;
      dialog.innerHTML = `<div class="media-detail__inner"><div class="media-detail__header"><div><h3 id="media-article-detail-title">${esc(article.display_title || article.title)}</h3><p>${esc(article.publisher)} · ${esc(STATUS_LABELS[article.status] || article.status)}</p></div><button type="button" class="media-button" data-close-detail>Close</button></div>${notice ? message(notice, refreshedDetail && article.admission_hold ? "" : "success") : ""}
        <div class="media-detail__grid"><div>${article.admin_preview_image_path && imageUrl ? `<img class="media-detail__preview" src="${esc(imageUrl)}" alt="">` : `<div class="media-thumb-fallback media-detail__preview">No permitted preview</div>`}<span class="media-image-state media-image-state--${esc(imageState[0])}">${esc(imageState[1])}</span>${imageFailureHtml(article)}</div>
        <dl><dt>Canonical URL</dt><dd><a href="${esc(article.canonical_url)}" target="_blank" rel="noopener noreferrer">Open publisher ↗</a></dd><dt>Author</dt><dd>${esc(article.author || "—")}</dd><dt>Published</dt><dd>${esc(formatPublishedDateTime(article.published_at))}</dd><dt>Discovered</dt><dd>${esc(formatUtcDateTime(article.discovered_at))}</dd><dt>Approved</dt><dd>${esc(formatUtcDateTime(article.approved_at))}</dd><dt>Updated</dt><dd data-detail-updated>${esc(formatUtcDateTime(article.updated_at))}</dd><dt>Approval</dt><dd>${esc(article.approval_method || "—")}${article.approval_author_rule_key ? ` · ${esc(article.approval_author_rule_key)}` : ""}</dd></dl></div>
        <section><h4>Article Status</h4><div class="media-inline-form" data-detail-status><label class="media-field"><span>Change to</span><select><option value="">Choose status…</option>${availableStatusActions(article).map(([next, label, action]) => `<option value="${next}" data-action="${action}">${esc(label)}</option>`).join("")}</select></label><button type="button" class="media-save-state" disabled aria-label="Saved/current" title="Saved/current">💾</button></div>${socialSelectionHtml("manual", articleSocialOptions(data, article, facebookData), true)}<div data-detail-status-message aria-live="polite"></div></section>
        ${admissionHoldHtml(article.admission_hold)}
        ${possibleDuplicateDetailHtml(data.possible_duplicate)}
        <section><h4>Title</h4>${titleEditorHtml(article)}</section>
        ${directPublishHtml(data, article)}
        ${blueskyHistoryHtml(data, article)}
        ${facebookHistoryHtml(data, article)}
        ${threadsHistoryHtml(data)}
        <section><h4>Author</h4><form class="media-inline-form" data-detail-author><label class="media-field media-field--grow"><span>Author</span><input name="author" maxlength="500" value="${esc(article.author || "")}" autocomplete="off"></label><button class="media-button media-button--primary">Save Author</button></form><p class="media-subtext">Single line, maximum 500 characters. Saving a blank value clears the authoritative Author.</p><div data-detail-author-message></div></section>
        <section><h4>Publication date</h4><form class="media-inline-form" data-detail-publication-date><label class="media-field media-field--grow"><span>Publication date</span><input name="publication_date" type="date" value="${esc(publicationInputs.date)}"></label><label class="media-field media-field--grow"><span>Publication time (UTC, optional)</span><input name="publication_time" type="time" value="${esc(publicationInputs.time)}"></label><button class="media-button media-button--primary" data-save-publication-date>Save publication date</button>${article.published_at ? `<button type="button" class="media-button" data-clear-publication-date>Clear publication date</button>` : ""}</form><div data-detail-publication-date-message></div></section>
        ${remoteImageControls}
        ${articleImagePolicyHtml(article)}
        ${localImageControls}
        <section><h4>Reload metadata</h4>${article.source_key === "the-guardian" && guardianRouteKeys.length ? `<label class="media-field"><span>Preferred Guardian RSS route</span><select data-guardian-route>${guardianRouteKeys.map(route => `<option value="${esc(route)}">${esc(route)}</option>`).join("")}<option value="">Search configured feeds</option></select></label>` : ""}<button class="media-button" data-reload-metadata>Reload metadata</button><div data-metadata-result aria-live="polite"></div></section>
        <section><h4>Publication name</h4><form class="media-inline-form" data-detail-publication-name><label class="media-field media-field--grow"><span>Publication name</span><input name="name" maxlength="200" required value="${esc(article.publisher || "")}" autocomplete="off"></label><button class="media-button media-button--primary">Save publication name</button></form><p class="media-subtext">Current attribution is ${esc(publicationAttributionLabel(article))}. Saving makes your correction operator-confirmed and protects it from automatic metadata refresh; it changes no source or article identity.</p><div data-detail-publication-name-message aria-live="polite"></div></section>
        ${hasLegacySubstackInboxIdentity(article) ? `<section><h4>Correct legacy Substack identity</h4><p>Enter the exact public publication-specific /p/ permalink. Media verifies the public article and publication metadata before showing a confirmation; the private inbox URL is never fetched.</p><form class="media-inline-form" data-identity-correction><label class="media-field media-field--grow"><span>Public Substack article URL</span><input name="url" type="url" maxlength="2048" required placeholder="https://publication.substack.com/p/article-slug"></label><button class="media-button">Preview identity correction</button></form><div data-identity-correction-result aria-live="polite"></div></section>` : ""}
        <section><details><summary>Discovery evidence and recent events (raw ISO UTC)</summary><pre>${esc(JSON.stringify({ discovery_evidence: data.discovery_evidence, events: data.events }, null, 2))}</pre></details></section></div>`;
      const close = dialog.querySelector("[data-close-detail]");
      close.addEventListener("click", () => { revokeRemoteImagePreview(dialog); dialog.close(); });
      dialog.addEventListener("close", () => revokeRemoteImagePreview(dialog), { once: true });
      if (restoreCloseFocus) close.focus({ preventScroll: true });
      const detailStatus = dialog.querySelector("[data-detail-status]");
      detailStatus?.querySelector("select")?.addEventListener("change", event => {
        const button = detailStatus.querySelector("button");
        button.disabled = !event.currentTarget.value;
        button.classList.toggle("is-unsaved", Boolean(event.currentTarget.value));
        button.setAttribute("aria-label", event.currentTarget.value ? "Save status change" : "Saved/current");
        button.title = event.currentTarget.value ? "Save status change" : "Saved/current";
        const manual = dialog.querySelector("[data-manual-social]");
        if (manual) { manual.hidden = event.currentTarget.value !== "approved"; clearSocialSelection(manual); }
        clearSocialSelection(dialog.querySelector("[data-direct-social]"));
        if (dialog.querySelector("[data-direct-publish]")) dialog.querySelector("[data-direct-publish]").disabled = true;
      });
      detailStatus?.querySelector("button")?.addEventListener("click", () => void saveDetailStatus(id, detailStatus, dialog));
      bindSocialSelection(dialog.querySelector("[data-manual-social]"));
      const directPublish = dialog.querySelector("[data-direct-publish]");
      bindSocialSelection(dialog.querySelector("[data-direct-social]"), () => {
        directPublish.disabled = !hasSocialSelection(dialog.querySelector("[data-direct-social]"));
      });
      directPublish?.addEventListener("click", () => void publishArticle(id, dialog));
      dialog.querySelector("[data-remote-image-selection]")?.addEventListener("submit", event => {
        event.preventDefault(); void validateRemotePublisherImage(id, event.currentTarget, article, dialog);
      });
      dialog.querySelector("[data-clear-publisher-image]")?.addEventListener("click", () =>
        void clearPublisherImage(id, article, dialog));
      dialog.querySelector("[data-restore-automatic-image]")?.addEventListener("click", () =>
        void restoreAutomaticPublisherImage(id, article, dialog));
      if (selectedStatus) {
        const select = detailStatus?.querySelector("select");
        if (select && [...select.options].some(option => option.value === selectedStatus)) {
          select.value = selectedStatus;
          select.dispatchEvent(new Event("change", { bubbles: true }));
        }
      }
      dialog.querySelector("[data-detail-author]")?.addEventListener("submit", event => { event.preventDefault(); void saveDetailAuthor(id, new FormData(event.currentTarget).get("author"), dialog); });
      dialog.querySelector("[data-detail-publication-name]")?.addEventListener("submit", event => { event.preventDefault(); void savePublicationName(id, new FormData(event.currentTarget).get("name"), article, dialog); });
      const identityCorrectionForm = dialog.querySelector("[data-identity-correction]");
      identityCorrectionForm?.addEventListener("submit", event => {
        event.preventDefault(); void previewIdentityCorrection(id, new FormData(event.currentTarget).get("url"), article, dialog);
      });
      identityCorrectionForm?.addEventListener("input", event => {
        if (event.target?.name !== "url") return;
        identityCorrectionForm.dataset.previewSequence = String(Number(identityCorrectionForm.dataset.previewSequence || 0) + 1);
        delete identityCorrectionForm.dataset.previewedUrl;
        const previewButton = identityCorrectionForm.querySelector("button[type=submit]");
        if (previewButton) previewButton.disabled = false;
        const output = dialog.querySelector("[data-identity-correction-result]");
        output.innerHTML = message("The proposed URL changed. Create a fresh preview before confirming a correction.", "error");
      });
      dialog.querySelector("[data-detail-publication-date]")?.addEventListener("submit", event => { event.preventDefault(); void savePublicationDate(id, event.currentTarget, dialog); });
      dialog.querySelector("[data-clear-publication-date]")?.addEventListener("click", () => void clearPublicationDate(id, dialog));
      bindAdmissionRecheck(dialog, article.admission_hold, async (notice, receipt) => {
        const fresh = await request(`articles/${id}`);
        const table = state.root.querySelector("[data-article-table]");
        updateArticleFromMutation(id, { ...fresh.article, local_image_exists: fresh.article.local_image?.exists });
        if (table && state.articles.some(row => String(row.id) === String(id))) {
          ++articleRefreshSequence;
          table.removeAttribute("aria-busy");
          rerenderArticleTable();
        }
        if (dialog.open && sequence === articleDetailSequence) {
          const reportedInHold = receipt.recheck?.status === "checked" &&
            fresh.article.admission_hold?.last_result === receipt.recheck.result;
          await openArticle(id, reportedInHold ? "" : notice, "", { data: fresh, facebookData });
        }
        void refreshMediaHealth();
      });
      bindDetailTitleEditor(dialog, article);
      dialog.querySelector("[data-reload-metadata]")?.addEventListener("click", async event => {
        const button = event.currentTarget;
        button.disabled = true;
        try { await reloadMetadata(id, article, dialog); }
        finally { button.disabled = false; }
      });
      dialog.querySelector("[data-operator-image-identity]")?.addEventListener("submit", event => {
        event.preventDefault();
        void previewOperatorImageIdentity(id, event.currentTarget, article, dialog);
      });
      dialog.querySelector("[data-article-image-policy]")?.addEventListener("submit", event => {
        event.preventDefault(); void saveArticleImagePolicy(id, article, event.currentTarget, dialog);
      });
      dialog.querySelector("[data-local-image-upload]")?.addEventListener("submit", event => {
        event.preventDefault(); void uploadLocalImage(id, article, event.currentTarget, dialog);
      });
      for (const form of dialog.querySelectorAll("[data-publisher-image-upload], [data-independent-image-upload]")) {
        const input = form.elements.image;
        const preview = form.querySelector("[data-upload-preview]");
        const save = form.querySelector("button[type='submit']");
        save.disabled = true;
        input.addEventListener("change", async () => {
          if (preview.hasAttribute("src")) URL.revokeObjectURL(preview.src);
          preview.removeAttribute("src"); preview.hidden = true; save.disabled = true;
          const file = input.files?.[0];
          const feedback = dialog.querySelector("[data-image-selection-message]");
          if (!file) { feedback.innerHTML = message("Choose an image file to preview."); return; }
          if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
            feedback.innerHTML = message("Unsupported file type. Choose a JPEG, PNG or WebP image.", "error"); return;
          }
          if (!file.size || file.size > 5 * 1024 * 1024) {
            feedback.innerHTML = message(file.size ? "The image exceeds 5 MiB. Choose a smaller image." : "The selected file is empty.", "error"); return;
          }
          feedback.innerHTML = message("Decoding candidate image…");
          const candidate = URL.createObjectURL(file);
          try {
            await decodeRemotePreview(candidate);
            if (input.files?.[0] !== file || !form.isConnected) return;
            preview.src = candidate; preview.hidden = false; save.disabled = false;
            feedback.innerHTML = message("Candidate preview ready. Review the image and rights before saving.");
          } catch { if (input.files?.[0] === file && form.isConnected) feedback.innerHTML = message("The browser could not decode this image. Choose a valid JPEG, PNG or WebP file.", "error"); }
          finally { if (preview.src !== candidate) URL.revokeObjectURL(candidate); }
        });
      }
      dialog.querySelector("[data-publisher-image-upload]")?.addEventListener("submit", event => {
        event.preventDefault(); void uploadArticleImageSelection(id, article, event.currentTarget, dialog, "publisher_upload");
      });
      dialog.querySelector("[data-independent-image-upload]")?.addEventListener("submit", event => {
        event.preventDefault(); void uploadArticleImageSelection(id, article, event.currentTarget, dialog, "independent_upload");
      });
      dialog.querySelector("[data-independent-image-upload] [name='credit_required']")?.addEventListener("change", event => {
        const form = event.currentTarget.form;
        const credit = form?.elements.credit;
        if (credit) credit.required = event.currentTarget.value === "yes";
      });
      dialog.querySelector("[data-remove-local-image]")?.addEventListener("click", () => {
        void clearPublisherImage(id, article, dialog);
      });
      const currentPreview = dialog.querySelector(".media-detail__preview[src]");
      if (currentPreview) {
        const stateLabel = currentPreview.parentElement?.querySelector(".media-image-state");
        const markRendered = () => {
          if (stateLabel) stateLabel.textContent = imageState[1] + " · rendered";
        };
        const markUnavailable = () => {
          currentPreview.outerHTML = `<div class="media-thumb-fallback media-detail__preview">Image unavailable</div>`;
          if (stateLabel) stateLabel.textContent = "Eligible selection · binary delivery unavailable";
          if (article.local_image?.exists || article.image_selection?.content_sha256) {
            const status = dialog.querySelector("[data-image-selection-message]");
            if (status) status.innerHTML = message("Media could not load the retained bytes. The current selection is still recorded. Recheck availability or upload a replacement.", "error");
          }
        };
        currentPreview.addEventListener("load", markRendered, { once: true });
        currentPreview.addEventListener("error", markUnavailable, { once: true });
        if (currentPreview.complete) {
          if (currentPreview.naturalWidth) markRendered(); else markUnavailable();
        }
      }
    } catch (error) {
      if (!dialog.open || sequence !== articleDetailSequence) return;
      dialog.innerHTML = `<div class="media-detail__inner"><h3 id="media-article-detail-title">Article details unavailable</h3>${message(error.message, "error")}<button type="button" class="media-button" data-close-detail>Close</button></div>`;
      const close = dialog.querySelector("[data-close-detail]");
      close.addEventListener("click", () => dialog.close());
      close.focus({ preventScroll: true });
    }
  }

  function refreshOpenArticle(dialog, id, notice, output) {
    const detail = output.closest(".media-detail__inner");
    if (!dialog.open || dialog.firstElementChild !== detail) return;
    if (detail.querySelector('[data-detail-status][aria-busy="true"]')) {
      output.innerHTML = message(notice, "success");
      return;
    }
    return openArticle(id, notice);
  }

  async function saveArticleImagePolicy(id, article, form, dialog) {
    const output = dialog.querySelector("[data-article-image-policy-message]");
    const values = new FormData(form);
    const imagePolicy = String(values.get("image_policy") || "");
    const confirmed = values.get("confirm_local_copy_permitted") === "on";
    if (imagePolicy === "local_copy_permitted" && !confirmed) {
      output.innerHTML = message("Explicitly confirm the local-copy permission decision before saving.", "error"); return;
    }
    if (article.image_policy === "local_copy_permitted" && imagePolicy !== "local_copy_permitted" &&
        !window.confirm("Changing this article away from local_copy_permitted immediately makes its retained image ineligible for delivery and Bluesky. The R2 object will not be automatically deleted. Continue?")) return;
    const button = form.querySelector("button[type='submit']");
    button.disabled = true;
    const body = { image_policy: imagePolicy,
      confirm_local_copy_permitted: imagePolicy === "local_copy_permitted" && confirmed };
    try {
      await request(`articles/${id}/image-policy`, { method: "PUT", idempotent: "image_policy",
        revision: article.revision, body });
      await renderArticles(false);
      await refreshOpenArticle(dialog, id, imagePolicy === article.image_policy
        ? imagePolicy === "local_copy_permitted"
          ? "Local-copy permission confirmed."
          : "Article image policy is unchanged."
        : "Article image policy updated.", output);
    } catch (error) { button.disabled = false; output.innerHTML = message(error.message, "error"); }
  }

  async function uploadLocalImage(id, article, form, dialog) {
    const output = dialog.querySelector("[data-local-image-message]");
    const file = new FormData(form).get("image");
    if (!(file instanceof File) || !file.size) {
      output.innerHTML = message("Choose an image file.", "error"); return;
    }
    if (file.size > 5 * 1024 * 1024) {
      output.innerHTML = message("The image exceeds the 5 MiB maximum.", "error"); return;
    }
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
      output.innerHTML = message("Choose a JPEG, PNG or WebP image.", "error"); return;
    }
    const button = form.querySelector("button[type='submit']");
    if (!button) {
      output.innerHTML = message("Retained image upload is unavailable. Reload the dashboard and try again.", "error");
      return;
    }
    button.disabled = true;
    try {
      await binaryRequest(`articles/${id}/local-image`, { method: "PUT", idempotent: "local_image",
        revision: article.revision, headers: { "Content-Type": file.type }, body: file });
      await renderArticles(false);
      await refreshOpenArticle(dialog, id, article.local_image?.exists
        ? "Retained local image replaced." : "Retained local image uploaded.", output);
    } catch (error) { button.disabled = false; output.innerHTML = message(metadataReason(error.message), "error"); }
  }

  async function uploadArticleImageSelection(id, article, form, dialog, selectionType) {
    const output = dialog.querySelector("[data-image-selection-message]");
    const values = new FormData(form);
    const file = values.get("image");
    if (!(file instanceof File) || !file.size) {
      output.innerHTML = message("Choose an image file.", "error"); return;
    }
    if (file.size > 5 * 1024 * 1024) {
      output.innerHTML = message("The image exceeds the 5 MiB maximum.", "error"); return;
    }
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
      output.innerHTML = message("Choose a JPEG, PNG or WebP image.", "error"); return;
    }
    if (values.get("confirm_article_image_and_rights") !== "on") {
      output.innerHTML = message("Confirm the article identity and applicable image rights before uploading.", "error"); return;
    }
    if (selectionType === "independent_upload" && !["yes", "no"].includes(values.get("credit_required"))) {
      output.innerHTML = message("Choose Yes or No for the attribution requirement.", "error"); return;
    }
    const metadata = {
      selection_type: selectionType,
      confirm_article_image_and_rights: true,
      ...(selectionType === "publisher_upload" ? {
        source_image_url: String(values.get("source_image_url") || "").trim() || null,
        origin_reference: String(values.get("origin_reference") || "").trim() || undefined,
        modified: values.get("modified") === "on",
      } : {
        rights_basis: String(values.get("rights_basis") || "").trim(),
        origin_type: String(values.get("origin_type") || ""),
        origin_reference: String(values.get("origin_reference") || "").trim() || undefined,
        credit_required: values.get("credit_required") === "yes",
        credit: String(values.get("credit") || "").trim() || undefined,
        modified: values.get("modified") === "on",
        public_website_use: values.get("public_website_use") === "on",
      }),
    };
    if (selectionType === "publisher_upload" && !metadata.source_image_url && !metadata.origin_reference) {
      output.innerHTML = message("Provide the original URL or describe the publisher file provenance.", "error"); return;
    }
    if (selectionType === "independent_upload" && metadata.origin_type === "licensed" && !metadata.origin_reference) {
      output.innerHTML = message("Enter the source and licence reference.", "error"); return;
    }
    if (!form.querySelector("[data-upload-preview]")?.getAttribute("src")) {
      output.innerHTML = message("Preview the candidate file before saving.", "error"); return;
    }
    const button = form.querySelector("button[type='submit']");
    if (!button) return;
    button.disabled = true;
    output.innerHTML = message("Validating and saving the selected image…");
    // Header values must be ASCII; preserve non-ASCII licence and credit text as JSON escapes.
    const selectionHeader = JSON.stringify(metadata).replace(/[^\x20-\x7e]/g, character =>
      "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"));
    if (selectionHeader.length > 4096) {
      button.disabled = false;
      output.innerHTML = message("The image provenance and rights exceed the metadata limit. Shorten the details.", "error");
      return;
    }
    const fingerprint = `${selectionType}:${JSON.stringify(metadata)}:${file.name}:${file.size}:${file.lastModified}`;
    try {
      await binaryRequest(`articles/${id}/image-selection/upload`, {
        method: "PUT", revision: article.revision,
        idempotencyKey: retryableIdempotencyKey(form, "article_image_selection", fingerprint),
        headers: { "Content-Type": file.type, "X-Media-Image-Selection": selectionHeader },
        body: file,
      });
      clearRetryableIdempotencyKey(form);
      revokeRemoteImagePreview(dialog);
      await renderArticles(false);
      await refreshOpenArticle(dialog, id,
        selectionType === "publisher_upload" ? "Publisher image copy saved." : "Independent image and rights saved.", output);
    } catch (error) {
      button.disabled = false;
      output.innerHTML = message(metadataReason(error.message), "error");
    }
  }

  async function refreshStaleImageEditor(dialog, id, url, output) {
    if (!dialog.open || dialog.firstElementChild !== output.closest(".media-detail__inner")) return;
    const refreshSequence = articleDetailSequence + 1;
    await openArticle(id, "The article changed. Review the current image selection, confirm the candidate URL and validate it again.");
    if (!dialog.open || articleDetailSequence !== refreshSequence) return;
    const currentForm = dialog.querySelector("[data-remote-image-selection]");
    if (currentForm && currentForm.elements.publisher_image_url) {
      currentForm.elements.publisher_image_url.value = url;
      currentForm.elements.confirm_article_image_and_rights.checked = false;
    }
  }

  async function validateRemotePublisherImage(id, form, article, dialog) {
    const output = dialog.querySelector("[data-remote-image-message]");
    const button = form.querySelector("button[type='submit']");
    const values = new FormData(form);
    const identity = {
      publisher_image_url: String(values.get("publisher_image_url") || "").trim(),
      confirm_article_image_and_rights: values.get("confirm_article_image_and_rights") === "on",
    };
    const oldObjectUrl = form.dataset.previewObjectUrl;
    if (oldObjectUrl) URL.revokeObjectURL(oldObjectUrl);
    delete form.dataset.previewObjectUrl;
    button.disabled = true;
    output.innerHTML = message("Retrieving and validating the candidate image…");
    let candidateObjectUrl = null;
    try {
      const preview = await imagePreviewRequest(`articles/${id}/metadata/preview`, {
        operator_image_identity: identity, render_image: true, expected_revision: article.revision,
      });
      if (!Number.isSafeInteger(preview.revision) || preview.revision < 0) {
        throw new Error("Media did not return an article revision. Reopen the detail and try again.");
      }
      if (preview.revision !== article.revision) {
        await refreshStaleImageEditor(dialog, id, identity.publisher_image_url, output);
        return;
      }
      candidateObjectUrl = URL.createObjectURL(preview.blob);
      await decodeRemotePreview(candidateObjectUrl);
      form.dataset.previewObjectUrl = candidateObjectUrl;
      const same = identity.publisher_image_url === (article.og_image_url || "");
      const replace = Boolean(article.image_selection || article.local_image?.exists || article.og_image_url && !same);
      const alreadyProtected = Boolean(article.publisher_image_selection?.protected && !article.image_selection && !article.local_image?.exists);
      const protectSameImage = same && !alreadyProtected && !replace;
      output.innerHTML = `<div class="media-message">
        <p>Current: ${article.og_image_url ? esc(article.og_image_url) : "—"}</p>
        <p>Proposed: ${esc(identity.publisher_image_url)}</p>
        <p>Validated host: ${esc(preview.host || "—")} · ${esc(preview.validation)}</p>
        <img class="media-remote-image-preview" src="${esc(candidateObjectUrl)}" alt="Validated candidate publisher image">
        ${same && alreadyProtected ? message("This URL is already selected and protected.") : `<button type="button" class="media-button media-button--primary" data-save-remote-image>${protectSameImage ? "Confirm and protect" : replace ? "Replace selected image" : "Save image selection"}</button>`}
        <div data-remote-image-save-message aria-live="polite"></div>
      </div>`;
      output.querySelector("[data-save-remote-image]")?.addEventListener("click", async event => {
        const save = event.currentTarget;
        const current = new FormData(form);
        if (String(current.get("publisher_image_url") || "").trim() !== identity.publisher_image_url ||
            current.get("confirm_article_image_and_rights") !== "on") {
          output.innerHTML = message("The URL or confirmation changed. Validate and preview the current choice again.", "error");
          return;
        }
        if (replace && !window.confirm("Replace the current selected image with this publisher URL?")) return;
        save.disabled = true;
        try {
          const saved = await request(`articles/${id}/metadata/apply`, { method: "PUT", idempotent: "metadata",
            body: { expected_revision: article.revision,
              expected_current_image_url: article.og_image_url || null,
              expected_proposed_image_url: identity.publisher_image_url,
              replace_existing_image: replace, apply_publisher_display_title: false,
              operator_image_identity: identity } });
          if (saved?.changed === false && saved?.reason === "publisher_image_already_selected") {
            revokeRemoteImagePreview(dialog);
            await refreshOpenArticle(dialog, id, "Image URL is already selected and protected.",
              dialog.querySelector("[data-remote-image-state-message]"));
            void renderArticles(false);
            return;
          }
          if (saved?.article?.og_image_url !== identity.publisher_image_url) {
            throw new Error("Media did not confirm the saved image URL.");
          }
          revokeRemoteImagePreview(dialog);
          await refreshOpenArticle(dialog, id, article.image_policy === "local_copy_permitted" ? "Publisher image URL saved and protected. A retained copy is still required for delivery." : "Remote image selection saved and protected.",
            dialog.querySelector("[data-remote-image-state-message]"));
          void renderArticles(false);
        } catch (error) {
          if (error.message === "article_revision_changed" || error.message === "metadata_article_changed") {
            await refreshStaleImageEditor(dialog, id, identity.publisher_image_url, output); return;
          }
          save.disabled = false;
          const messageNode = output.querySelector("[data-remote-image-save-message]");
          if (messageNode) messageNode.innerHTML = message(manualImageErrorText(error), "error");
        }
      });
    } catch (error) {
      if (candidateObjectUrl) URL.revokeObjectURL(candidateObjectUrl);
      if (form.dataset.previewObjectUrl === candidateObjectUrl) delete form.dataset.previewObjectUrl;
      if (error.message === "article_revision_changed") {
        await refreshStaleImageEditor(dialog, id, identity.publisher_image_url, output); return;
      }
      output.innerHTML = message(manualImageErrorText(error), "error");
    } finally { button.disabled = false; }
  }

  async function changeRemotePublisherImageState(id, article, dialog, operation) {
    const output = dialog.querySelector("[data-remote-image-state-message]");
    const restoring = operation === "restore";
    const prompt = restoring
      ? "Restore automatic selection? This clears the saved image choice and queues recovery where eligible."
      : "Clear the publisher URL or uploaded image and protect the clear from metadata reload and repair?";
    if (!window.confirm(prompt)) return;
    const button = dialog.querySelector(restoring ? "[data-restore-automatic-image]" : "[data-clear-publisher-image]");
    if (button) button.disabled = true;
    output.innerHTML = message(restoring ? "Restoring automatic selection…" : "Clearing and protecting the image…");
    try {
      const saved = await request(`articles/${id}/metadata/apply`, { method: "PUT", idempotent: "metadata",
        body: { expected_revision: article.revision,
          expected_current_image_url: article.og_image_url || null,
          expected_proposed_image_url: null, replace_existing_image: false,
          apply_publisher_display_title: false,
          ...(restoring ? { restore_automatic_selection: true } : { confirm_image_clear: true }) } });
      if (saved?.changed === false) {
        revokeRemoteImagePreview(dialog);
        await refreshOpenArticle(dialog, id, restoring
          ? "Automatic selection is already restored."
          : "The image URL is already clear and protected.", output);
        void renderArticles(false);
        return;
      }
      if (saved?.article?.og_image_url !== null) throw new Error("Media did not confirm the cleared image URL.");
      revokeRemoteImagePreview(dialog);
      await refreshOpenArticle(dialog, id, restoring
        ? "Automatic selection restored. Eligible image recovery can resume."
        : "Image URL cleared and protected.", output);
      void renderArticles(false);
    } catch (error) {
      if (button) button.disabled = false;
      output.innerHTML = message(metadataReason(error.message), "error");
    }
  }

  function clearPublisherImage(id, article, dialog) {
    return changeRemotePublisherImageState(id, article, dialog, "clear");
  }

  function restoreAutomaticPublisherImage(id, article, dialog) {
    return changeRemotePublisherImageState(id, article, dialog, "restore");
  }

  async function previewOperatorImageIdentity(id, form, article, dialog) {
    const output = dialog.querySelector("[data-operator-image-message]");
    const preview = form.querySelector("button[type='submit']");
    const values = new FormData(form);
    const identity = {
      publisher_image_url: String(values.get("publisher_image_url") || "").trim(),
      confirm_article_image_and_rights: values.get("confirm_article_image_and_rights") === "on",
    };
    preview.disabled = true;
    output.innerHTML = message("Checking the publisher image URL…");
    try {
      const data = await request(`articles/${id}/metadata/preview`, {
        method: "POST", body: { operator_image_identity: identity, expected_revision: article.revision },
      });
      if (data.admission_hold) {
        await refreshOpenArticle(dialog, id, "", output);
        return;
      }
      if (data.article?.revision !== article.revision) {
        await refreshStaleImageEditor(dialog, id, identity.publisher_image_url, output); return;
      }
      const image = data.changes?.image;
      if (!image) {
        output.innerHTML = metadataDiagnostics(data);
        return;
      }
      output.innerHTML = `<div class="media-message">
        <p>Current: ${esc(image.current ?? "—")}</p>
        <p>Proposed: ${esc(image.proposed)}</p>
        <button type="button" class="media-button media-button--primary" data-apply-operator-image>${image.replacement_required ? "Replace publisher image URL" : "Save publisher image URL"}</button>
        <div data-operator-image-apply-message aria-live="polite"></div>
      </div>`;
      const apply = output.querySelector("[data-apply-operator-image]");
      apply.addEventListener("click", async () => {
        const current = new FormData(form);
        if (String(current.get("publisher_image_url") || "").trim() !== identity.publisher_image_url ||
            current.get("confirm_article_image_and_rights") !== "on") {
          output.innerHTML = message("Preview the current URL and confirmation before saving.", "error");
          return;
        }
        if (image.replacement_required && !window.confirm("Replace the current publisher image URL?")) return;
        apply.disabled = true;
        try {
          const saved = await request(`articles/${id}/metadata/apply`, {
            method: "PUT", idempotent: "metadata", body: {
              expected_revision: article.revision,
              expected_current_image_url: image.current,
              expected_proposed_image_url: image.proposed,
              replace_existing_image: image.replacement_required,
              apply_publisher_display_title: false,
              operator_image_identity: identity,
            },
          });
          if (saved?.article?.og_image_url !== image.proposed) throw new Error("Media did not confirm the publisher image URL.");
          await refreshOpenArticle(dialog, id, "Publisher image URL saved. You can now upload the retained copy.", output);
          void renderArticles(false);
        } catch (error) {
          if (error.message === "article_revision_changed" || error.message === "metadata_article_changed") {
            await refreshStaleImageEditor(dialog, id, identity.publisher_image_url, output); return;
          }
          apply.disabled = false;
          output.querySelector("[data-operator-image-apply-message]").innerHTML = message(metadataReason(error.message), "error");
        }
      });
    } catch (error) {
      if (error.message === "article_revision_changed") {
        await refreshStaleImageEditor(dialog, id, identity.publisher_image_url, output); return;
      }
      output.innerHTML = message(metadataReason(error.message), "error");
    } finally { preview.disabled = false; }
  }

  async function removeLocalImage(id, article, dialog) {
    const output = dialog.querySelector("[data-local-image-message]");
    const button = dialog.querySelector("[data-remove-local-image]");
    button.disabled = true;
    try {
      await binaryRequest(`articles/${id}/local-image`, { method: "DELETE",
        idempotent: "local_image_remove", revision: article.revision });
      await renderArticles(false);
      await refreshOpenArticle(dialog, id, "Retained local image removed. Publisher provenance is unchanged.", output);
    } catch (error) { button.disabled = false; output.innerHTML = message(error.message, "error"); }
  }

  async function saveDetailStatus(id, control, dialog) {
    const select = control.querySelector("select");
    const action = select.selectedOptions[0]?.dataset.action;
    const button = control.querySelector("button");
    const output = dialog.querySelector("[data-detail-status-message]");
    if (!action || button.disabled) return;
    const body = socialSelectionBody(select.value === "approved" ? dialog.querySelector("[data-manual-social]") : null);
    control.setAttribute("aria-busy", "true");
    select.disabled = true;
    button.disabled = true;
    output.textContent = "";
    let data;
    try {
      data = await request(`articles/${id}/${action}`, { method: "POST", idempotent: "status", body });
    } catch (error) {
      control.removeAttribute("aria-busy");
      select.disabled = false;
      button.disabled = false;
      output.innerHTML = message(error.message, "error");
      return;
    }
    let returnFocus;
    if (dialog.open && dialog.contains(control)) {
      ++articleDetailSequence;
      dialog.close();
      returnFocus = document.activeElement;
    }
    updateArticleFromMutation(id, data?.article);
    await refreshArticleTable(false, "Article status saved.");
    if (returnFocus && !returnFocus.isConnected && document.activeElement === document.body) {
      const headline = state.root.querySelector(`[data-article-id="${id}"] [data-open-article]`);
      (headline || state.root.querySelector("[data-table-search] input"))?.focus();
    }
  }

  async function publishArticle(id, dialog) {
    const button = dialog.querySelector("[data-direct-publish]");
    const output = dialog.querySelector("[data-direct-publish-message]");
    const body = socialSelectionBody(dialog.querySelector("[data-direct-social]"));
    if (!Object.values(body).some(Boolean)) return;
    button.disabled = true;
    try {
      await request(`articles/${id}/publish`, { method: "POST", idempotent: "publish", body });
      await renderArticles(false);
      await refreshOpenArticle(dialog, id, "Selected social publication request(s) accepted.", output);
    } catch (error) {
      button.disabled = false;
      output.innerHTML = message(error.message, "error");
    }
  }

  async function savePublicationName(id, value, article, dialog) {
    const output = dialog.querySelector("[data-detail-publication-name-message]");
    const form = dialog.querySelector("[data-detail-publication-name]");
    const button = form.querySelector("button");
    const raw = String(value ?? "");
    const name = raw.trim();
    if (!name || [...name].length > 200 || /[\r\n\u2028\u2029\u0000-\u001f\u007f]/u.test(raw)) {
      output.innerHTML = message("Enter a non-empty, single-line publication name up to 200 characters.", "error");
      return;
    }
    button.disabled = true;
    try {
      const data = await request(`articles/${id}/publication-name`, { method: "PUT",
        idempotencyKey: retryableIdempotencyKey(form, "publication_name",
          JSON.stringify([id, article.revision, name])), revision: article.revision, body: { name } });
      clearRetryableIdempotencyKey(form);
      updateArticleFromMutation(id, data?.article);
      await renderArticles(false);
      await refreshOpenArticle(dialog, id, "Publication name saved and protected from automatic metadata refresh.", output);
    } catch (error) {
      button.disabled = false;
      output.innerHTML = message(error.message, "error");
    }
  }

  async function previewIdentityCorrection(id, value, article, dialog) {
    const output = dialog.querySelector("[data-identity-correction-result]");
    const form = dialog.querySelector("[data-identity-correction]");
    const button = form.querySelector("button");
    const url = String(value ?? "").trim();
    if (!url) { output.innerHTML = message("Enter the exact public Substack /p/ permalink.", "error"); return; }
    const previewSequence = Number(form.dataset.previewSequence || 0) + 1;
    form.dataset.previewSequence = String(previewSequence);
    delete form.dataset.previewedUrl;
    const isCurrentPreview = () => form.dataset.previewSequence === String(previewSequence) &&
      String(form.elements.url.value || "").trim() === url;
    button.disabled = true;
    output.innerHTML = message("Verifying the public article identity and publication attribution…");
    try {
      const data = await request(`articles/${id}/identity-correction/preview`, {
        method: "POST", idempotencyKey: retryableIdempotencyKey(form, "identity_preview",
          JSON.stringify([id, article.revision, url])), revision: article.revision, body: { url },
      });
      if (!isCurrentPreview()) return;
      const correction = data.identity_correction;
      const before = correction.before;
      const after = correction.after;
      const evidence = correction.evidence || {};
      output.innerHTML = `<div class="media-message media-message--success">The proposed public page passed bounded article identity and access checks. Review the evidence and corroborate that it is the same article before applying.</div>
        <dl><dt>Current headline</dt><dd>${esc(before.title || "Unavailable")}</dd>
        <dt>Proposed public headline</dt><dd>${esc(after.target_headline || "Unavailable")}</dd>
        <dt>Current publication name</dt><dd>${esc(before.publisher || "Unavailable")}</dd>
        <dt>Proposed publication name</dt><dd>${esc(after.target_publisher || "Unavailable")}</dd>
        <dt>Current URL</dt><dd><a href="${esc(before.canonical_url)}" target="_blank" rel="noopener noreferrer">${esc(before.canonical_url)}</a></dd>
        <dt>Proposed URL</dt><dd><a href="${esc(after.target_canonical_url)}" target="_blank" rel="noopener noreferrer">${esc(after.target_canonical_url)}</a></dd>
        <dt>Current source</dt><dd>${esc(before.source_name || before.source_key)} · ${esc(before.canonical_domain || "")}</dd>
        <dt>Proposed source</dt><dd>${esc(after.target_source_name || after.target_source_key)} · ${esc(after.target_domain)}</dd>
        <dt>Public-page evidence</dt><dd>${evidence.public_article_verified ? "Public article verified" : "Not verified"}; ${evidence.access_identity_verified ? "access and URL identity signals verified" : "bounded URL identity verified"}; ${esc(evidence.identity_diagnostic || "exact identity")}; ${esc(evidence.method || "shared metadata")}</dd>
        <dt>Publication attribution evidence</dt><dd>${esc(evidence.publication_name_source || "unavailable")}</dd></dl>
        ${after.publication_name_confirmation_required ? `<p class="media-subtext">The proposed publication name comes from a configured source hint, not verified public article metadata.</p><label class="media-field"><span><input type="checkbox" data-publication-name-confirmation> I independently confirm this exact publication name for the article.</span></label>` : ""}
        <p class="media-subtext">Headline comparison is not proof that two URLs identify the same article. Independently corroborate the proposed URL against the existing record.</p>
        <label class="media-field"><span><input type="checkbox" data-same-article-confirmation> I independently confirm that the proposed public URL is this existing article.</span></label>
        <button type="button" class="media-button media-button--primary" data-confirm-identity-correction disabled>Confirm identity correction</button>
        <p class="media-subtext">The article ID, status, history, images and publication records stay attached to this article. No approval or social/email publication is triggered.</p>`;
      const confirmation = output.querySelector("[data-same-article-confirmation]");
      const publicationNameConfirmation = output.querySelector("[data-publication-name-confirmation]");
      const confirmButton = output.querySelector("[data-confirm-identity-correction]");
      form.dataset.previewedUrl = url;
      const updateConfirmAvailability = () => {
        confirmButton.disabled = !confirmation.checked ||
          Boolean(after.publication_name_confirmation_required && !publicationNameConfirmation?.checked);
      };
      confirmation?.addEventListener("change", updateConfirmAvailability);
      publicationNameConfirmation?.addEventListener("change", updateConfirmAvailability);
      confirmButton?.addEventListener("click", () => {
        if (isCurrentPreview() && form.dataset.previewedUrl === url && confirmation?.checked &&
            (!after.publication_name_confirmation_required || publicationNameConfirmation?.checked)) {
          void applyIdentityCorrection(id, correction, dialog, confirmButton,
            Boolean(publicationNameConfirmation?.checked));
        }
      });
    } catch (error) {
      if (!isCurrentPreview()) return;
      const code = error.payload?.error;
      const text = code === "identity_correction_duplicate"
        ? "This public identity is already associated with another article. Open the existing record and review it; Media will not merge or replace either article."
        : code === "identity_correction_publication_name_unverified"
          ? "The public page did not provide a reliable publication name. Save the publication name you have verified, then preview the correction again."
          : code === "identity_correction_metadata_work_in_progress"
            ? "Metadata work is active for this article. Wait for it to finish, then preview again."
            : code === "identity_correction_admission_state"
              ? "Admission history is attached to this legacy identity, so Media cannot safely re-key it automatically."
              : code === "identity_correction_public_article_unverified"
                ? "Media could not verify this exact public article. Check the /p/ permalink and try again."
                : code === "identity_correction_source_image_policy_conflict"
                  ? "The publication source uses a different image policy. The correction is blocked to preserve the article’s current image access."
                  : code === "identity_correction_source_permissions_conflict"
                    ? "The new publication source does not independently support the current article body or search permissions. Resolve the source permissions before correcting identity."
                    : code === "identity_correction_publication_name_confirmation_required"
                      ? "Confirm the configured publication name explicitly, then retry the same preview."
                  : error.message;
      output.innerHTML = message(text, "error");
      if (code === "identity_correction_duplicate" && error.payload?.identity_correction) {
        const identity = error.payload.identity_correction;
        const before = identity.before || {};
        const after = identity.after || {};
        output.insertAdjacentHTML("beforeend", `<dl><dt>Current permalink</dt><dd>${esc(before.canonical_url || before.old_canonical_url || "Unavailable")}</dd>
          <dt>Current source</dt><dd>${esc(before.source_name || before.source_key || "Unavailable")}</dd>
          <dt>Proposed permalink</dt><dd>${esc(after.target_canonical_url || after.canonical_url || "Unavailable")}</dd>
          <dt>Proposed source</dt><dd>${esc(after.target_source_name || after.source_name || after.target_source_key || after.source_key || "Unavailable")}</dd>
          <dt>Publication name</dt><dd>${esc(after.target_publisher || after.publisher || "Not verified yet")}</dd></dl>`);
      }
      if (code === "identity_correction_duplicate" && Number.isInteger(Number(error.payload?.conflict?.id ?? error.payload?.conflict?.article_id))) {
        const conflictId = Number(error.payload.conflict.id ?? error.payload.conflict.article_id);
        output.insertAdjacentHTML("beforeend", `<button type="button" class="media-button" data-open-identity-conflict>Open existing article #${esc(conflictId)}</button>`);
        output.querySelector("[data-open-identity-conflict]")?.addEventListener("click", () => void openArticle(conflictId));
      }
      if (code === "identity_correction_preview_expired") clearRetryableIdempotencyKey(form);
    } finally { if (isCurrentPreview()) button.disabled = false; }
  }

  async function applyIdentityCorrection(id, correction, dialog, confirmButton, publicationNameConfirmed = false) {
    const output = dialog.querySelector("[data-identity-correction-result]");
    const confirm = confirmButton || output.querySelector("[data-confirm-identity-correction]");
    if (confirm) confirm.disabled = true;
    try {
      await request(`articles/${id}/identity-correction/${encodeURIComponent(correction.id)}/apply`, {
        method: "PUT", idempotencyKey: retryableIdempotencyKey(confirm, "identity_correction",
          JSON.stringify([id, correction.id, correction.requested_revision, publicationNameConfirmed])),
        revision: correction.requested_revision, body: { same_article_confirmed: true,
          ...(publicationNameConfirmed ? { publication_name_confirmed: true } : {}) },
      });
      clearRetryableIdempotencyKey(confirm);
      state.selectors = { publications: [], authors: [] };
      await ensureSelectors();
      await renderArticles(false);
      await refreshOpenArticle(dialog, id, "Substack public article identity corrected.", output);
    } catch (error) {
      if (confirm) confirm.disabled = false;
      const code = error.payload?.error;
      const text = code === "identity_correction_duplicate"
        ? "Another article now owns this public identity. Open it and review the conflict; no records were merged."
        : code === "identity_correction_metadata_work_in_progress"
          ? "Metadata work became active. Wait for it to finish and create a fresh correction preview."
          : code === "identity_correction_admission_state"
            ? "Admission state changed during review. The correction stopped safely; review the record before retrying."
            : error.message;
      output.insertAdjacentHTML("afterbegin", message(text, "error"));
      if (code === "identity_correction_duplicate") {
        const before = correction.before || {};
        const after = correction.after || {};
        output.insertAdjacentHTML("beforeend", `<dl><dt>Current permalink</dt><dd>${esc(before.canonical_url || before.old_canonical_url || "Unavailable")}</dd>
          <dt>Proposed permalink</dt><dd>${esc(after.target_canonical_url || after.canonical_url || "Unavailable")}</dd>
          <dt>Proposed source</dt><dd>${esc(after.target_source_name || after.source_name || after.target_source_key || after.source_key || "Unavailable")}</dd>
          <dt>Publication name</dt><dd>${esc(after.target_publisher || after.publisher || "Not verified")}</dd></dl>`);
      }
      if (code === "identity_correction_duplicate" && Number.isInteger(Number(error.payload?.conflict?.id ?? error.payload?.conflict?.article_id))) {
        const conflictId = Number(error.payload.conflict.id ?? error.payload.conflict.article_id);
        output.insertAdjacentHTML("beforeend", `<button type="button" class="media-button" data-open-identity-conflict>Open existing article #${esc(conflictId)}</button>`);
        output.querySelector("[data-open-identity-conflict]")?.addEventListener("click", () => void openArticle(conflictId));
      }
    }
  }

  async function saveDetailAuthor(id, value, dialog) {
    const output = dialog.querySelector("[data-detail-author-message]");
    const saveButton = dialog.querySelector("[data-detail-author] button");
    const rawAuthor = String(value ?? "");
    if (/[\r\n\u2028\u2029]/u.test(rawAuthor)) {
      output.innerHTML = message("Author must be a single line.", "error");
      return;
    }
    const author = rawAuthor.trim() || null;
    saveButton.disabled = true;
    try {
      await request(`articles/${id}/author`, {
        method: "PUT",
        idempotent: "author",
        body: { author },
      });
      state.selectors = { publications: [], authors: [] };
      await renderArticles(false);
      await refreshOpenArticle(dialog, id, author === null ? "Author cleared." : "Author saved.", output);
    } catch (error) {
      saveButton.disabled = false;
      output.innerHTML = message(error.message, "error");
    }
  }

  async function updatePublicationDate(id, publishedAt, dialog, successMessage) {
    const form = dialog.querySelector("[data-detail-publication-date]");
    const output = dialog.querySelector("[data-detail-publication-date-message]");
    const buttons = form.querySelectorAll("button");
    buttons.forEach(button => { button.disabled = true; });
    try {
      const data = await request(`articles/${id}/published-at`, {
        method: "PUT",
        idempotent: "published-at",
        body: { published_at: publishedAt },
      });
      updateArticleFromMutation(id, data?.article);
      await renderArticles(false);
      await refreshOpenArticle(dialog, id, successMessage, output);
    } catch (error) {
      buttons.forEach(button => { button.disabled = false; });
      output.innerHTML = message(error.message, "error");
    }
  }

  async function savePublicationDate(id, form, dialog) {
    const values = new FormData(form);
    const date = String(values.get("publication_date") || "");
    const time = String(values.get("publication_time") || "");
    const output = dialog.querySelector("[data-detail-publication-date-message]");
    if (time && !date) {
      output.innerHTML = message("Enter a publication date before adding a UTC time.", "error");
      return;
    }
    if (!date) {
      output.innerHTML = message("Enter a publication date, or use Clear publication date.", "error");
      return;
    }
    const publishedAt = time ? new Date(`${date}T${time}:00.000Z`).toISOString() : date;
    await updatePublicationDate(id, publishedAt, dialog, "Publication date saved.");
  }

  async function clearPublicationDate(id, dialog) {
    await updatePublicationDate(id, null, dialog, "Publication date cleared.");
  }

  async function reloadMetadata(id, article, dialog) {
    const output = dialog.querySelector("[data-metadata-result]"); output.innerHTML = message("Reloading bounded publisher metadata…");
    if (article.admission_hold && article.status === "pending") {
      output.innerHTML = message(`${admissionReason(article.admission_hold)}. Use Recheck publisher to verify availability.`);
      return;
    }
    try {
      if (article.source_key === "the-guardian") {
        const routeKey = dialog.querySelector("[data-guardian-route]")?.value || null;
        const data = await request(`articles/${id}/guardian-image-refresh/preview`, { method: "POST", body: { route_key: routeKey } });
        if (data.admission_hold) {
          await refreshOpenArticle(dialog, id, "", output);
          return;
        }
        const refresh = data.refresh;
        const diagnostics = metadataReason(refresh?.reason);
        if (!refresh?.proposed_image || refresh.current_image?.url === refresh.proposed_image.url) {
          output.innerHTML = message(diagnostics || metadataReason("metadata_complete_or_unchanged"));
          return;
        }
        output.innerHTML = `${diagnostics ? message(diagnostics) : ""}<div class="media-message">
          <strong>Guardian RSS image · ${esc(refresh.route_key)}</strong>
          <p>Current: ${esc(refresh.current_image?.url ?? "—")}</p>
          <p>Proposed: ${esc(refresh.proposed_image.url)}</p>
          <button class="media-button media-button--primary" data-apply-guardian-image>${refresh.current_image ? "Replace image" : "Apply image"}</button>
          <div data-guardian-apply-message aria-live="polite"></div></div>`;
        const apply = output.querySelector("[data-apply-guardian-image]");
        apply.addEventListener("click", async () => {
          if (refresh.current_image && !window.confirm("Replace the current publisher preview image?")) return;
          apply.disabled = true;
          try {
            const saved = await request(`articles/${id}/guardian-image-refresh/apply`, { method: "POST", idempotent: "guardian_image", body: {
              route_key: refresh.route_key,
              preferred_route_key: refresh.preferred_route_key,
              expected_revision: refresh.article.revision,
              expected_current_image_url: refresh.current_image?.url ?? null,
              proposed_image_url: refresh.proposed_image.url,
              confirm_replace_existing: true,
            } });
            if (!saved?.changed) throw new Error("Media did not confirm the Guardian RSS image change.");
            await refreshOpenArticle(dialog, id, "Guardian RSS image applied.", output);
            void renderArticles(false);
          } catch (error) {
            apply.disabled = false;
            output.querySelector("[data-guardian-apply-message]").innerHTML = message(metadataReason(error.message), "error");
          }
        });
        return;
      }
      const data = await request(`articles/${id}/metadata/preview`, { method: "POST", body: {} });
      if (data.admission_hold && article.status === "pending") {
        await openArticle(id);
        return;
      }
      const changes = data.changes || {};
      const fields = [
        ["verified_headline", "verified original headline"], ["exact_headline", "Original headline"],
        ["publication", "Publication"],
        ["author", "Author"], ["published_at", "Publication date"],
        ["image", "Preview image"], ["publisher_display_title", "Compact display title"],
      ].filter(([key]) => changes[key]);
      const diagnostics = metadataDiagnostics(data);
      if (!fields.length) {
        output.innerHTML = diagnostics || message(metadataReason("metadata_complete_or_unchanged"));
        return;
      }
      const displayValue = (key, value) => key === "published_at"
        ? formatPublishedDateTime(value) : value == null || value === "" ? "—" : String(value);
      output.innerHTML = `${diagnostics}<div class="media-message"><strong>Publisher metadata proposals</strong>
        <p>Select each change to apply. Current values remain until Media accepts the save.</p>
        <div class="media-metadata-choices">${fields.map(([key, label]) => {
          const change = changes[key];
          return `<label class="media-field"><span><input type="checkbox" data-metadata-field="${key}"> Apply ${label}${key === "image" && change.replacement_required ? " (replace existing image)" : ""}</span>
            <span>Current: ${esc(displayValue(key, change.current))}</span>
            <span>Proposed: ${esc(displayValue(key, change.proposed))}</span></label>`;
        }).join("")}</div>
        <button class="media-button media-button--primary" data-apply-metadata disabled>Apply selected changes</button>
        <div data-metadata-apply-message aria-live="polite"></div></div>`;
      const selections = [...output.querySelectorAll("[data-metadata-field]")];
      const apply = output.querySelector("[data-apply-metadata]");
      selections.forEach(choice => choice.addEventListener("change", () => {
        apply.disabled = !selections.some(input => input.checked);
      }));
      apply.addEventListener("click", async () => {
        const selected = new Set(selections.filter(input => input.checked).map(input => input.dataset.metadataField));
        if (!selected.size) return;
        const image = selected.has("image") ? changes.image : null;
        if (image?.replacement_required && !confirm("Replace the current publisher preview image with the proposed image?")) return;
        const body = {
          expected_current_image_url: data.article?.og_image_url ?? changes.image?.current ?? article.og_image_url ?? null,
          expected_proposed_image_url: image?.expected_proposed_image_url ?? image?.proposed ?? null,
          replace_existing_image: Boolean(image?.replacement_required),
          apply_publisher_display_title: selected.has("publisher_display_title"),
          ...(selected.has("publisher_display_title")
            ? { expected_publisher_display_title: changes.publisher_display_title.proposed } : {}),
          expected_current_published_at: selected.has("published_at") ? changes.published_at.current : null,
          expected_proposed_published_at: selected.has("published_at") ? changes.published_at.proposed : null,
          apply_publisher_published_at: selected.has("published_at"),
        };
        if (Number.isSafeInteger(data.article?.revision)) body.expected_revision = data.article.revision;
        for (const key of ["verified_headline", "exact_headline", "publication", "author"]) {
          if (selected.has(key)) body[key] = changes[key];
        }
        const status = output.querySelector("[data-metadata-apply-message]");
        apply.disabled = true;
        try {
          const saved = await request(`articles/${id}/metadata/apply`, {
            method: "PUT", idempotent: "metadata", body,
          });
          if (saved?.changed === false || !saved?.article) {
            throw new Error("Media did not confirm a metadata change. Reload the article and review it again.");
          }
          const expected = { verified_headline: "title", exact_headline: "title", publication: "publisher", author: "author",
            published_at: "published_at", image: "og_image_url", publisher_display_title: "display_title" };
          for (const key of selected) {
            if (saved.article[expected[key]] !== changes[key].proposed) {
              throw new Error("Media returned a different value. Reload the article and review it again.");
            }
          }
          await renderArticles(false);
          await refreshOpenArticle(dialog, id, "Selected metadata changes applied.", output);
        } catch (error) {
          apply.disabled = false;
          status.innerHTML = message(metadataReason(error.message), "error");
        }
      });
    } catch (error) { output.innerHTML = message(metadataErrorText(error), "error"); }
  }

  async function hydrateAiPreviewDetail(row) {
    const id = row.dataset.aiId;
    if (!id || row.dataset.aiPublished === "true") return;
    let detail = articleDetailCache.get(id);
    if (!detail) {
      detail = request(`articles/${id}`).then(data => data?.article || null).catch(() => null);
      articleDetailCache.set(id, detail);
    }
    const article = await detail;
    const published = formatPublicationDate(article?.published_at);
    if (!published || !row.isConnected) return;
    const date = row.querySelector("[data-ai-preview-date]");
    if (date) date.textContent = ` · ${published}`;
    const homepageDate = formatPublicationDate(article?.published_at);
    const homepageDateNode = row.querySelector("[data-homepage-preview-date]");
    if (homepageDateNode && homepageDate) homepageDateNode.textContent = ` · ${homepageDate}`;
    row.dataset.aiPublished = "true";
  }

  function hydrateAiPreviewDetails() {
    const rows = [...state.root.querySelectorAll("[data-ai-id]")];
    const pending = rows.filter(row => row.dataset.aiPublished !== "true");
    if (!("IntersectionObserver" in window)) {
      pending.forEach(row => void hydrateAiPreviewDetail(row));
      return;
    }
    const observer = new IntersectionObserver(entries => entries.forEach(entry => {
      if (!entry.isIntersecting) return;
      observer.unobserve(entry.target);
      void hydrateAiPreviewDetail(entry.target);
    }), { rootMargin: "160px" });
    pending.forEach(row => observer.observe(row));
  }

  function updateArticleFromMutation(id, changed) {
    const index = state.articles.findIndex(article => String(article.id) === String(id));
    if (index >= 0 && changed) state.articles[index] = { ...state.articles[index], ...changed };
    articleDetailCache.delete(String(id));
  }

  function rerenderArticleTable() {
    const table = state.root.querySelector("[data-article-table]");
    if (!table) return;
    table.innerHTML = articleTableHtml();
    bindArticleTableEvents();
  }

  async function refreshAiUsage() {
    const current = state.root.querySelector("[data-ai-usage]");
    if (!current) return;
    const usage = await request("ai-usage", { params: new URLSearchParams({ limit: "1" }) }).catch(() => null);
    if (!usage) return;
    state.aiUsage = usage;
    current.outerHTML = aiUsageHtml();
  }

  function bindDetailTitleEditor(dialog, article) {
    const editor = dialog.querySelector("[data-ai-id]");
    bindTitleEditor(editor, (changed, action) => {
      if (!dialog.open || !editor.isConnected) return;
      const restoreFocus = editor.contains(document.activeElement) ||
        document.activeElement === dialog || document.activeElement === document.body;
      Object.assign(article, changed);
      dialog.querySelector("#media-article-detail-title").textContent = article.display_title || article.title;
      dialog.querySelector("[data-detail-updated]").textContent = formatUtcDateTime(article.updated_at);
      editor.outerHTML = titleEditorHtml(article);
      bindDetailTitleEditor(dialog, article);
      if (restoreFocus) {
        const nextEditor = dialog.querySelector("[data-ai-id]");
        const target = nextEditor.querySelector(`[data-ai-action="${action}"]`) || nextEditor.querySelector("[data-ai-edit]");
        target.focus({ preventScroll: true });
      }
    });
  }

  function bindTitleEditor(editor, onSaved) {
    const original = editor.querySelector("[data-original-title]");
    const display = editor.querySelector("[data-ai-edit]");
    const publisherTitle = JSON.parse(editor.dataset.publisherTitle);
    const updatePreviews = () => {
      const title = display.value.trim() || original.value.trim() || publisherTitle;
      editor.querySelectorAll("[data-ai-preview-title]").forEach(preview => {
        preview.textContent = displayTitleWrapping(title);
      });
    };
    original.addEventListener("input", updatePreviews);
    display.addEventListener("input", updatePreviews);
    const image = editor.querySelector("[data-ai-preview-image]");
    image?.addEventListener("error", () => image.remove(), { once: true });

    const save = async button => {
      if (button.disabled) return;
      const id = editor.dataset.aiId;
      const action = button.dataset.aiAction;
      const output = editor.querySelector("[data-ai-message]");
      const title = original.value.trim();
      if (action === "save-original" &&
          (!title || title.length > 1000 || /[\p{Cc}\u2028\u2029]/u.test(original.value))) {
        output.innerHTML = message("Enter a single-line original title of 1 to 1,000 characters.", "error");
        original.focus();
        return;
      }
      const controls = editor.querySelectorAll("button, input");
      const buttonText = button.textContent;
      controls.forEach(control => { control.disabled = true; });
      let data;
      let notice;
      try {
        if (action === "save-original") {
          data = await request(`articles/${id}/original-title`, { method: "PUT", idempotent: "original-title",
            revision: editor.dataset.articleRevision, body: { title: original.value, expected_title: publisherTitle } });
          notice = data.changed ? "Original title saved." : "Original title is unchanged.";
        } else if (action === "generate") {
          button.textContent = "Generating AI title…";
          output.innerHTML = message("Generating one accounted AI title suggestion…");
          data = await request(`articles/${id}/display-title/generate-ai`, { method: "POST", idempotent: "ai-title" });
          notice = data.generation?.outcome === "no_change"
            ? "AI found no useful title change; the matching suggestion is pending for review."
            : "AI title suggestion generated and left pending for review.";
          void refreshAiUsage();
        } else if (action === "accept-ai" || action === "reject-ai") {
          data = await request(`articles/${id}/display-title/${action}`, { method: "POST" });
          notice = "Title decision saved.";
        } else {
          const clear = action === "clear";
          data = await request(`articles/${id}/display-title`, { method: "PUT",
            body: { display_title: clear ? null : display.value } });
          notice = clear ? "Publisher original restored." : "Human display title saved.";
        }
      } catch (error) {
        const detail = action === "save-original" && error.message === "article_revision_changed"
          ? "This article changed. Copy your correction, then refresh Articles or reopen the pop-up to load the current title."
          : error.message;
        output.innerHTML = message(detail, "error");
        controls.forEach(control => { control.disabled = false; });
        button.textContent = buttonText;
        if (editor.contains(document.activeElement) || document.activeElement === document.body) {
          button.focus({ preventScroll: true });
        }
        return;
      }
      state.titleMessages.set(id, { text: notice, kind: "success" });
      updateArticleFromMutation(id, data.article);
      onSaved?.(data.article, action);
      if (action === "save-original") await refreshArticleTable(false, notice);
      else rerenderArticleTable();
    };
    editor.addEventListener("submit", event => {
      event.preventDefault();
      void save(event.submitter || event.target.querySelector("button[type='submit']"));
    });
    editor.addEventListener("click", event => {
      const button = event.target.closest("button[data-ai-action]:not([type='submit'])");
      if (button) void save(button);
    });
  }

  function runsState(kind) {
    return kind === "gdelt" ? state.gdeltRuns : state.publisherRuns;
  }

  function formatGdeltMinute(value) {
    const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})00$/.exec(String(value || ""));
    return match ? `${match[3]}/${match[2]}/${match[1]} ${match[4]}:${match[5]} UTC` : formatUtcDateTime(value, false);
  }


  const HEALTH_REASONS = {
    no_discovery_runs: "No discovery attempts recorded",
    not_scheduled_configuration_mismatch: "Enabled, but not scheduled due to configuration mismatch",
    repeated_discovery_failure: "Repeated discovery failures",
    no_recent_success: "No recent successful discovery",
    discovery_overdue: "Discovery overdue",
    latest_transient_failure: "Latest discovery failed with a transient error",
    latest_validation_failure: "Latest discovery failed feed validation",
    repeated_validation_failure: "Repeated feed validation failures",
    openaq_poll_phase_missing: "Missing OpenAQ polling phase in publisher configuration",
    openaq_poll_phase_invalid: "Invalid OpenAQ polling phase in publisher configuration",
    latest_run_failed: "Latest run failed",
    latest_run_skipped: "Latest run skipped",
    stalled_run: "Discovery appears stalled",
  };

  const DISCOVERY_SCHEDULE_STATES = {
    scheduled: "Scheduled",
    not_due: "Not yet due",
    eligible: "Eligible now",
    slot_claimed: "Current slot reserved",
    cooldown: "Publisher cooldown",
    invalid_configuration: "Invalid configuration",
  };

  const DISCOVERY_FAILURE_KINDS = {
    deterministic_validation: "Feed validation",
    transient: "Transient failure",
  };

  const RSS_CONFIGURATION_REASONS = {
    unsupported_source: "This source is outside the supported RSS publisher list",
    source_disabled: "The source is disabled",
    source_type: "The source type must be publisher",
    canonical_domain: "The canonical domain does not match the supported publisher",
    discovery_method: "The discovery method must be RSS",
    unsupported_publication_policy: "The publication policy must be manual or auto-approve",
    review_level: "The review level must be Standard",
    content_fetch_policy: "The content-fetch policy must be discovery metadata only",
    ai_content_policy: "The AI content policy does not match the supported publisher policy",
    image_policy: "The image policy must be remote preview",
    search_index_policy: "The search-index policy is unsupported",
    route_count: "The number of configured RSS routes does not match the supported route count",
    missing_route_key: "A required RSS route key is missing",
    unexpected_route_key: "An RSS route key is invalid or unexpected",
    duplicate_route_key: "An RSS route key is configured more than once",
    feed_url: "The configured RSS feed URL does not match the supported route",
    max_items: "The configured maximum items does not match the supported route limit",
    invalid_source_schema: "The source settings fail schema validation",
    invalid_discovery_config_json: "The discovery configuration contains invalid JSON",
  };

  function healthSourceReason(source) {
    if (source.reason === "not_scheduled_configuration_mismatch" &&
        Array.isArray(source.configuration_diagnostics)) {
      const details = source.configuration_diagnostics.flatMap(diagnostic => {
        if (!Object.hasOwn(RSS_CONFIGURATION_REASONS, diagnostic?.code)) return [];
        const label = RSS_CONFIGURATION_REASONS[diagnostic.code];
        return [label + (diagnostic.route_key ? " (" + diagnostic.route_key + ")" : "") + "."];
      });
      if (details.length) return "Enabled, but not scheduled. " + details.join(" ");
    }
    return HEALTH_REASONS[source.reason] || source.reason;
  }

  function healthIssue(source) {
    const broken = (source.routes || []).filter(route => route.status !== "healthy");
    const reason = source.reason ? healthSourceReason(source)
      : broken.slice(0, 4).map(route => (route.route_key || "Source-wide") + ": " +
          (HEALTH_REASONS[route.reason] || route.reason || "Unknown") +
          (route.latest_error_code ? " (" + route.latest_error_code + ")" : "")).join("; ") +
        (broken.length > 4 ? "; and " + (broken.length - 4) + " more" : "");
    return '<li class="media-health__issue media-health__issue--' + esc(source.status) +
      '"><strong>' + esc(source.name) + '</strong>' +
      (source.auto_approval ? ' <small>Auto-approval</small>' : '') +
      '<span>' + esc(reason) + '</span></li>';
  }

  function healthSchedule(route) {
    const cadence = Number.isFinite(route.normal_poll_interval_minutes)
      ? "Every " + route.normal_poll_interval_minutes / 60 + " hours" : "";
    const phase = route.poll_phase_utc ? "Phase " + route.poll_phase_utc + ":00 UTC" : "";
    const schedule = DISCOVERY_SCHEDULE_STATES[route.schedule_state];
    const cooldown = route.cooldown_until
      ? "Cooldown until " + formatUtcDateTime(route.cooldown_until) : "";
    const next = route.next_eligible_scan_at && route.schedule_state !== "eligible"
      ? "Next " + formatUtcDateTime(route.next_eligible_scan_at) : "";
    return [cadence, phase, cooldown || schedule, next].filter(Boolean).map(esc).join("<br>") || "—";
  }

  function healthFailure(route) {
    const code = Object.hasOwn(route, "last_failed_error_code")
      ? route.last_failed_error_code : route.latest_error_code;
    const kind = DISCOVERY_FAILURE_KINDS[route.last_failure_kind];
    return [code, kind, route.last_failed_at && formatUtcDateTime(route.last_failed_at)]
      .filter(Boolean).map(esc).join("<br>") || "—";
  }

  function renderMediaHealth(data, error = "") {
    const el = state.root?.querySelector("[data-media-health]");
    if (!el) return;
    const heading = '<div class="media-health__heading"><h3>Discovery and automatic publishing health</h3>' +
      '<button class="media-button" type="button" data-media-health-refresh>Refresh</button></div>';
    let body = '<p>Loading health…</p>';
    if (error) {
      body = '<p class="media-health__error">Unable to load health: ' + esc(error) + '</p>';
    } else if (data) {
      const sources = Array.isArray(data.sources) ? data.sources : [];
      const social = Array.isArray(data.social) ? data.social : [];
      const affected = sources.filter(source => source.status !== "healthy").sort((a, b) =>
        Number(b.auto_approval) - Number(a.auto_approval) ||
        (a.status === "critical" ? -1 : 1) - (b.status === "critical" ? -1 : 1));
      const severe = affected.some(source => source.status === "critical") ||
        social.some(row => row.severity === "critical");
      body = '<p><strong>' + esc(severe ? "Needs attention" :
        affected.length || social.length ? "Warnings" : "Healthy") + '</strong> · ' +
        affected.length + ' publishers affected · ' + social.length +
        ' unresolved automatic social publications · Updated ' +
        esc(formatUtcDateTime(data.generated_at)) + '</p>';
      body += affected.length ? '<h4>Publisher discovery</h4><ul class="media-health__issues">' +
        affected.map(healthIssue).join("") + '</ul>' : '<p>No publisher discovery problems detected.</p>';
      if (social.length) body += '<h4>Automatic social publications</h4><ul class="media-health__issues">' +
        social.map(row => '<li class="media-health__issue media-health__issue--' +
          esc(row.severity) + '"><strong>' + esc(row.channel) + ' · article ' +
          esc(row.article_id) + '</strong><span>' + esc(row.status) +
          (row.last_error_code ? " · " + esc(row.last_error_code) : "") +
          '</span></li>').join("") + '</ul>';
      const admission = data.publisher_admission;
      if (admission) {
        const count = key => Number(admission[key]) >= admission.count_cap
          ? `${admission.count_cap}+` : Number(admission[key] || 0);
        body += '<p><strong>Publisher admission</strong> · ' + count("deferred") +
          ' deferred · ' + count("due") + ' due · ' + count("exhausted") +
          ' exhausted · ' + count("approved_anomalies") + ' approved for review · ' +
          count("released_last_7_days") + ' released and ' + count("failed_last_7_days") + ' failed in the last 7 days</p>';
        const rows = Array.isArray(admission.approved_review) ? admission.approved_review : [];
        if (rows.length) body += '<p>Review approved articles ' + rows.map(row =>
          `<button type="button" class="media-button" data-admission-review="${esc(row.article_id)}">${esc(row.article_id)}</button>`).join(" ") + '</p>';
      }
      const routeRows = sources.flatMap(source => (source.routes || []).map(route =>
        '<tr><td>' + esc(source.name) + (source.auto_approval ? ' (Auto)' : '') +
        '</td><td>' + esc(route.route_key || "Source-wide") + '</td><td>' +
        esc(route.status) + (route.reason
          ? '<br>' + esc(HEALTH_REASONS[route.reason] || route.reason) : '') +
        '</td><td>' + healthSchedule(route) + '</td><td>' + esc(formatUtcDateTime(route.last_success_at)) +
        '</td><td>' + esc(formatUtcDateTime(route.last_attempt_at)) +
        '</td><td>' + healthFailure(route) + '</td></tr>'));
      routeRows.push(...sources.filter(source => source.reason).map(source =>
        '<tr><td>' + esc(source.name) + '</td><td>Configuration</td><td>Critical</td>' +
        '<td>—</td><td>—</td><td>—</td><td>' + esc(healthSourceReason(source)) +
        '</td></tr>'));
      body += '<details class="media-health__details"><summary>All enabled publisher routes (' +
        routeRows.length + ')</summary><div class="media-table-wrap"><table class="media-table media-health__table">' +
        '<thead><tr><th>Publisher</th><th>Route</th><th>Health</th><th>Normal schedule UTC</th>' +
        '<th>Last success UTC</th><th>Last attempt UTC</th><th>Latest failure UTC</th></tr></thead><tbody>' +
        routeRows.join("") + '</tbody></table></div></details>';
    }
    el.innerHTML = '<section class="media-card media-health">' + heading + body + '</section>';
    for (const button of el.querySelectorAll("[data-admission-review]")) {
      button.addEventListener("click", () => void openArticle(Number(button.dataset.admissionReview)));
    }
    el.querySelector("[data-media-health-refresh]")?.addEventListener("click", () =>
      void refreshMediaHealth());
  }

  async function refreshMediaHealth() {
    renderMediaHealth(null);
    try { renderMediaHealth(await request("health")); }
    catch (error) { renderMediaHealth(null, error.message || "Unknown error"); }
  }

  function publisherRunsTable(rows) {
    return `<div class="media-table-wrap"><table class="media-table"><thead><tr><th>Publication</th><th>Route</th><th>Started UTC</th><th>Duration</th><th>Status</th><th>Seen</th><th>Inserted</th><th>Updated</th><th>Filtered</th><th>Invalid</th><th>Diagnostics</th></tr></thead><tbody>${rows.length ? rows.map(run => `<tr><td>${esc(run.source_name || run.source_key || "System")}</td><td>${esc(run.discovery_route_key || "—")}</td><td>${esc(formatUtcDateTime(run.started_at, false))}</td><td>${esc(duration(run.started_at, run.finished_at))}</td><td>${esc(run.status)}</td><td>${esc(run.items_seen)}</td><td>${esc(run.items_inserted)}</td><td>${esc(run.items_updated)}</td><td>${esc(run.items_filtered ?? 0)}</td><td>${esc(run.items_invalid)}</td><td>${run.error_code ? `<details><summary>${esc(run.error_code)} · raw ISO UTC evidence</summary><pre>${esc(JSON.stringify(run, null, 2))}</pre></details>` : "—"}</td></tr>`).join("") : `<tr><td colspan="11" class="media-empty">No discovery runs found.</td></tr>`}</tbody></table></div>`;
  }

  function gdeltRunsTable(rows) {
    return `<div class="media-table-wrap"><table class="media-table media-table--gdelt"><thead><tr><th>Started<br>UTC</th><th>Duration</th><th>Status</th><th>Window</th><th>Completed<br>through</th><th>Pairs<br>processed</th><th>Pairs<br>replayed</th><th>Missing<br>minutes</th><th>Matches</th><th>Candidates<br>inserted</th><th>Candidates<br>updated</th><th>UK<br>candidates</th><th>UK<br>promoted</th><th>Blocked<br>skipped</th><th>Malformed</th><th>Diagnostics</th></tr></thead><tbody>${rows.length ? rows.map(run => `<tr><td>${esc(formatUtcDateTime(run.started_at, false))}</td><td>${esc(duration(run.started_at, run.finished_at))}</td><td>${esc(run.status)}</td><td class="media-gdelt-window">${esc(formatGdeltMinute(run.window_start))} →<br>${esc(formatGdeltMinute(run.window_end))}</td><td>${esc(formatGdeltMinute(run.completed_through))}</td><td>${esc(run.complete_pairs_processed)}</td><td>${esc(run.complete_pairs_replayed)}</td><td>${esc(run.missing_minutes)}</td><td>${esc(run.matches_seen)}</td><td>${esc(run.candidates_inserted)}</td><td>${esc(run.candidates_updated)}</td><td>${esc(run.candidates_uk)}</td><td>${esc(run.uk_promoted)}</td><td>${esc(run.blocked_skipped ?? 0)}</td><td>${esc(run.malformed_rows)}</td><td>${run.error_code ? `<details><summary>${esc(run.error_code)} · stored run evidence</summary><pre>${esc(JSON.stringify(run, null, 2))}</pre></details>` : "—"}</td></tr>`).join("") : `<tr><td colspan="16" class="media-empty">No GDELT runs found.</td></tr>`}</tbody></table></div>`;
  }

  function imageDiagnosticsTable(rows) {
    return `<div class="media-table-wrap"><table class="media-table"><thead><tr><th>Publisher domain</th><th>Category</th><th>Reason</th><th>Extraction method</th><th>Request host</th><th>Rejected host</th><th>HTTP</th><th>Count</th><th>Latest check UTC</th></tr></thead><tbody>${rows.length ? rows.map(row => `<tr><td>${esc(row.source_domain || "—")}</td><td>${esc(row.category || "—")}</td><td>${esc(row.code || "—")}</td><td>${esc(row.extraction_method || "—")}</td><td>${esc(row.request_host || "—")}</td><td>${esc(row.rejected_host || "—")}</td><td>${esc(row.upstream_status || "—")}</td><td>${esc(row.occurrences ?? 0)}</td><td>${esc(formatUtcDateTime(row.last_checked_at, false))}</td></tr>`).join("") : `<tr><td colspan="9" class="media-empty">No image recovery diagnostics in the last seven days.</td></tr>`}</tbody></table></div>`;
  }

  function imageDiagnosticsCard() {
    const current = state.imageDiagnostics;
    const content = current.loading ? `<div class="media-loading">Loading image recovery diagnostics…</div>`
      : current.error ? message(current.error, "error") : imageDiagnosticsTable(current.rows || []);
    return `<section class="media-card"><div class="media-card__header"><div><h3>Image recovery diagnostics</h3><p>Up to 20 grouped, host-only diagnostics from the last seven days. Article URLs and response bodies are not included.</p></div><button type="button" class="media-button" data-refresh-image-diagnostics>Refresh</button></div>${content}</section>`;
  }

  function renderRunsView() {
    const kind = state.runsKind;
    const current = runsState(kind);
    const table = current.loading ? `<div class="media-loading">Loading ${kind === "gdelt" ? "GDELT" : "Publisher"} Runs…</div>`
      : current.error ? message(current.error, "error")
        : kind === "gdelt" ? gdeltRunsTable(current.rows || []) : publisherRunsTable(current.rows || []);
    setView(`<section class="media-card"><h3>Recent discovery runs</h3><p>Newest first; diagnostics are bounded to stored run evidence.</p><nav class="media-mini-nav" role="tablist" aria-label="Run type">${RUN_KINDS.map(runKind => `<button type="button" data-run-kind="${runKind}" role="tab" aria-selected="${runKind === kind}" class="${runKind === kind ? "is-active" : ""}">${runKind === "gdelt" ? "GDELT" : "Publisher"}</button>`).join("")}</nav>${table}</section>${imageDiagnosticsCard()}`);
    state.root.querySelectorAll("[data-run-kind]").forEach(button => button.addEventListener("click", () => {
      const nextKind = button.dataset.runKind;
      if (!RUN_KINDS.includes(nextKind) || nextKind === state.runsKind) return;
      state.runsKind = nextKind;
      void renderRuns(false);
    }));
    state.root.querySelector("[data-refresh-image-diagnostics]")?.addEventListener("click", () =>
      void renderImageDiagnostics(true));
  }

  async function renderImageDiagnostics(refresh) {
    const current = state.imageDiagnostics;
    if (!refresh && (current.rows !== null || current.loading)) return;
    current.loading = true;
    current.error = "";
    if (state.tab === "runs") renderRunsView();
    try {
      const data = await request("articles/metadata-diagnostics");
      current.rows = Array.isArray(data.diagnostics) ? data.diagnostics.slice(0, 20) : [];
    } catch (error) { current.error = error.message || "Image diagnostics are unavailable."; }
    finally {
      current.loading = false;
      if (state.tab === "runs") renderRunsView();
    }
  }

  async function renderRuns(refresh) {
    const kind = state.runsKind;
    const current = runsState(kind);
    void renderImageDiagnostics(refresh);
    if (!refresh && (current.rows !== null || current.loading)) {
      renderRunsView();
      return;
    }
    current.loading = true;
    current.error = "";
    renderRunsView();
    try {
      const data = await request(kind === "gdelt" ? "runs/gdelt" : "runs", { params: new URLSearchParams({ limit: "20" }) });
      current.rows = data.runs || [];
    } catch (error) {
      current.error = error.message;
    } finally {
      current.loading = false;
      if (state.tab === "runs" && state.runsKind === kind) renderRunsView();
    }
  }

  async function renderSources(append = false) {
    const sequence = ++sourceRefreshSequence;
    const visibility = state.sourcesVisibility;
    if (!append) {
      state.sourcesRows = []; state.sourceDomainRows = []; state.sourceAuthorRules = [];
      state.sourcesOffset = 0; state.sourceDomainsOffset = 0;
    }
    setView(`<section class="media-card">${state.sourcesFeedback ? message(state.sourcesFeedback, "success") : ""}<div class="media-loading">Loading Sources…</div></section>`);
    try {
      const data = await request("sources", { params: new URLSearchParams({ visibility,
        offset: String(state.sourcesOffset), domain_offset: String(state.sourceDomainsOffset) }) });
      if (sequence !== sourceRefreshSequence || state.tab !== "sources") return;
      state.sourcesRows.push(...(data.sources || []));
      state.sourceDomainRows.push(...(data.domain_blocks || []));
      const rules = new Map(state.sourceAuthorRules.map(rule => [rule.author_key, rule]));
      (data.author_rules || []).forEach(rule => rules.set(rule.author_key, rule));
      state.sourceAuthorRules = [...rules.values()];
      state.sourcesOffset = data.next_offset;
      state.sourceDomainsOffset = data.next_domain_offset;
      const rulesBySource = new Map(); state.sourceAuthorRules.forEach(rule => { const group = rulesBySource.get(rule.source_key) || []; group.push(rule); rulesBySource.set(rule.source_key, group); });
      setView(`<section class="media-card"><div class="media-toolbar"><div><h3>Sources</h3><p>Publication and author-rule changes apply to future discovery. Image-policy revocation takes effect immediately.</p></div><label class="media-source-visibility">Show: <select data-source-visibility aria-label="Source visibility">${[["non_blocked", "Non-blocked"], ["blocked", "Blocked"], ["all", "All"]].map(([value, label]) => `<option value="${value}"${visibility === value ? " selected" : ""}>${label}</option>`).join("")}</select></label><button class="media-button media-button--primary" data-toggle-add-source>+ Add Source</button></div>
        <div role="status">${state.sourcesFeedback ? message(state.sourcesFeedback, "success") : ""}</div><div data-add-source></div>
        <details class="media-domain-add"><summary>Block a publisher domain</summary><form class="media-inline-form" data-block-domain-form><label class="media-field"><span>Domain</span><input name="domain" required maxlength="254" placeholder="publisher.co.uk"></label><label class="media-field media-field--grow"><span>Reason (optional)</span><input name="reason" maxlength="1000"></label><button class="media-button" type="submit">Block domain</button></form><div data-domain-add-message></div></details>
        <div class="media-source-list">${state.sourcesRows.map(source => sourceCard(source, rulesBySource.get(source.source_key) || [])).join("")}${state.sourceDomainRows.map(domainBlockCard).join("")}${!state.sourcesRows.length && !state.sourceDomainRows.length ? `<div class="media-empty">No matching sources or domain decisions.</div>` : ""}</div>${data.has_more ? `<button class="media-button" data-more-sources>Load more</button>` : ""}</section>`);
      bindSourceActions();
      state.root.querySelector("[data-source-visibility]")?.addEventListener("change", event => {
        state.sourcesVisibility = event.target.value; state.sourcesFeedback = ""; void renderSources();
      });
      state.root.querySelector("[data-more-sources]")?.addEventListener("click", () => void renderSources(true));
      state.root.querySelectorAll("[data-domain-action]").forEach(button => button.addEventListener("click", () => void saveDomainBlock(button)));
      state.root.querySelector("[data-block-domain-form]")?.addEventListener("submit", event => {
        event.preventDefault(); void addDomainBlock(event.currentTarget);
      });
    } catch (error) {
      if (sequence === sourceRefreshSequence && state.tab === "sources") {
        setView(`<section class="media-card"><h3>Sources</h3>${state.sourcesFeedback ? message(state.sourcesFeedback, "success") : ""}${message(error.message, "error")}<button class="media-button" data-retry-sources>Refresh Sources</button></section>`);
        state.root.querySelector("[data-retry-sources]")?.addEventListener("click", () => void renderSources());
      }
    }
  }

  function domainBlockControls(domain, blocked, reason) {
    return `<section class="media-domain-controls"><h4>Publisher domain</h4><p><strong>${blocked ? "Blocked" : "Not blocked"}</strong> · ${esc(domain)}</p><div class="media-inline-form"><label class="media-field media-field--grow"><span>Reason (optional)</span><input data-domain-reason maxlength="1000" value="${esc(reason || "")}"></label><button class="media-button" data-domain-action="${blocked ? "unblock" : "block"}" data-domain="${esc(domain)}">${blocked ? "Unblock" : "Block"}</button></div><div data-domain-message></div></section>`;
  }

  function domainBlockCard(block) {
    return `<details class="media-source"><summary>${esc(block.domain)} · No source definition · ${block.blocked ? "Blocked" : "Not blocked"}</summary>${domainBlockControls(block.domain, block.blocked, block.reason)}</details>`;
  }

  async function saveDomainBlock(button) {
    const controls = button.closest(".media-domain-controls");
    const output = controls.querySelector("[data-domain-message]");
    const blocked = button.dataset.domainAction === "block";
    const domain = button.dataset.domain;
    button.disabled = true;
    try {
      const result = await request("source-domain-blocks", { method: "PUT", idempotent: "domain_block",
        body: { domain, blocked, reason: controls.querySelector("[data-domain-reason]").value.trim() } });
      state.sourcesFeedback = `${result.domain_block.domain} ${result.domain_block.blocked ? "blocked" : "unblocked"}. Sources refreshed; the domain may move out of this view. Saved source policies and historical articles are preserved.`;
      await renderSources();
    } catch (error) { button.disabled = false; output.innerHTML = message(error.message, "error"); }
  }

  async function addDomainBlock(form) {
    const values = new FormData(form);
    const button = form.querySelector("button");
    button.disabled = true;
    try {
      const result = await request("source-domain-blocks", { method: "PUT", idempotent: "domain_block",
        body: { domain: String(values.get("domain") || "").trim(), blocked: true,
          reason: String(values.get("reason") || "").trim() } });
      state.sourcesFeedback = `${result.domain_block.domain} blocked. Use the Blocked or All view to inspect it.`;
      await renderSources();
    } catch (error) {
      button.disabled = false;
      form.parentElement.querySelector("[data-domain-add-message]").innerHTML = message(error.message, "error");
    }
  }

  function sourceImagePolicyHtml(source) {
    const revocationWarning = source.image_policy === "local_copy_permitted"
      ? `<div class="media-message">Changing away from local_copy_permitted immediately makes retained copies for this source ineligible for delivery and Bluesky. R2 objects and audit metadata are not automatically deleted.</div>` : "";
    return `<section><h4>Image policy</h4><p>Current source image policy: <strong>${esc(source.image_policy)}</strong></p>${localCopyEvidenceHtml(source.local_copy_permission_evidence)}<div class="media-message">Granting local_copy_permitted is a source-wide permission decision. Existing article policies are not bulk-updated. Future newly created or discovered article rows currently inherit the source image policy.</div>${revocationWarning}<form class="media-inline-form" data-source-image-policy-form><label class="media-field"><span>Source image policy</span><select name="image_policy" data-source-image-policy><option value="blocked"${source.image_policy === "blocked" ? " selected" : ""}>blocked</option><option value="remote_preview"${source.image_policy === "remote_preview" ? " selected" : ""}>remote_preview</option><option value="local_copy_permitted"${source.image_policy === "local_copy_permitted" ? " selected" : ""}>local_copy_permitted</option></select></label><label class="media-field media-field--grow"><span>Permission/basis note</span><textarea name="permission_basis" maxlength="1000" placeholder="Required when granting or refreshing source-wide local-copy permission"></textarea></label><label class="media-toggle"><input name="confirm_local_copy_permitted" type="checkbox"> <span>I explicitly confirm source-wide permission for retained images and future article inheritance.</span></label><button type="submit" class="media-button media-button--primary">Save image policy</button></form><div data-source-image-message></div></section>`;
  }

  function sourceCard(source, rules) {
    let config = source.discovery_config_json; try { config = JSON.stringify(JSON.parse(config), null, 2); } catch (_error) {}
    const domains = source.publisher_domains || [{ domain: source.canonical_domain,
      blocked: source.domain_blocked, block_domain: source.domain_block_domain,
      reason: source.domain_block_reason }];
    const blockedCount = domains.filter(domain => domain.blocked).length;
    const domainStatus = blockedCount === domains.length ? "Blocked" : blockedCount ? "Some domains blocked" : "Not blocked";
    return `<details class="media-source${source.enabled ? "" : " media-danger-zone"}" data-source-key="${esc(source.source_key)}" data-current-image-policy="${esc(source.image_policy)}"><summary>${esc(source.name)} · ${source.enabled ? "Enabled" : "Disabled"} · ${domainStatus} · ${esc(source.publication_policy)}</summary><div class="media-source__grid">
      ${[["Canonical domain", source.canonical_domain], ["Source type", source.source_type], ["Discovery adapter", source.discovery_method], ["Review level", source.review_level], ["Content fetch", source.content_fetch_policy], ["AI content", source.ai_content_policy], ["Image policy", source.image_policy], ["Recent run", source.recent_run_status ? `${source.recent_run_status} · ${formatUtcDateTime(source.recent_run_started_at)}` : "No run"]].map(([label, value]) => `<div><span class="media-subtext">${label}</span>${esc(value)}</div>`).join("")}
      <label class="media-field"><span>Publication policy</span><select data-source-policy><option value="manual"${source.publication_policy === "manual" ? " selected" : ""}>manual</option><option value="auto_approve"${source.publication_policy === "auto_approve" ? " selected" : ""}>auto_approve</option></select></label>
      <label class="media-field"><span>Enabled</span><select data-source-enabled><option value="false"${!source.enabled ? " selected" : ""}>No</option><option value="true"${source.enabled ? " selected" : ""}>Yes</option></select></label>
      <button class="media-button media-button--primary" data-save-source>Save source policy</button></div>
      <details><summary>Bounded route/configuration</summary><pre>${esc(config)}</pre></details><div data-source-message></div>
      ${domains.length > 1 ? `<p>Each publisher domain has its own decision. Unblocked alternatives remain eligible; a partly blocked source appears in both visibility views.</p>` : ""}
      ${domains.map(domain => domainBlockControls(domain.block_domain || domain.domain, domain.blocked, domain.reason)).join("")}
      ${sourceImagePolicyHtml(source)}
      <div class="media-author-rules"><div class="media-toolbar"><h4>Author rules</h4>${source.source_key === "the-guardian" ? `<button class="media-button" data-add-author>+ Add author rule</button>` : ""}</div><div data-add-author-form></div>
      ${rules.length ? rules.map(authorRuleRow).join("") : `<p>No author rules.</p>`}</div></details>`;
  }

  function authorRuleRow(rule) {
    let aliases = rule.byline_aliases;
    if (typeof aliases === "string") { try { aliases = JSON.parse(aliases); } catch (_error) { aliases = [aliases]; } }
    const identity = [rule.author_key, rule.profile_url, rule.profile_rss_url, ...(Array.isArray(aliases) ? aliases : [])].filter(Boolean).join(" · ");
    return `<div class="media-author-rule" data-author-key="${esc(rule.author_key)}"><div><strong>${esc(rule.display_name)}</strong><span class="media-subtext">${esc(identity)}</span></div><label class="media-field"><span>Inclusion</span><select data-author-inclusion><option value="normal"${rule.inclusion_policy === "normal" ? " selected" : ""}>normal</option><option value="always_include"${rule.inclusion_policy === "always_include" ? " selected" : ""}>always_include</option></select></label><label class="media-field"><span>Publication</span><select data-author-publication><option value="inherit_source"${rule.publication_policy === "inherit_source" ? " selected" : ""}>inherit_source</option><option value="pending"${rule.publication_policy === "pending" ? " selected" : ""}>pending</option><option value="auto_approve"${rule.publication_policy === "auto_approve" ? " selected" : ""}>auto_approve</option></select></label><label class="media-field"><span>Enabled</span><select data-author-enabled><option value="true"${rule.enabled ? " selected" : ""}>Yes</option><option value="false"${!rule.enabled ? " selected" : ""}>No</option></select></label><button class="media-button" data-save-author>Save rule</button></div>`;
  }

  function bindSourceActions() {
    state.root.querySelector("[data-toggle-add-source]")?.addEventListener("click", () => {
      const target = state.root.querySelector("[data-add-source]"); target.innerHTML = `<form class="media-inline-form media-message" data-add-source-form><label class="media-field"><span>Stable source key</span><input name="source_key" required pattern="[a-z0-9]+(?:-[a-z0-9]+)*"></label><label class="media-field"><span>Display name</span><input name="name" required></label><label class="media-field"><span>Canonical domain</span><input name="canonical_domain" required placeholder="example.org"></label><label class="media-field"><span>Source type</span><select name="source_type"><option value="publisher">publisher</option><option value="government">government</option></select></label><button class="media-button media-button--primary">Create disabled definition</button></form><p class="media-subtext">Defaults: disabled, manual, standard, discovery metadata only, AI disabled, image blocked. No adapter or schedule is created.</p>`;
      target.querySelector("form")?.addEventListener("submit", event => { event.preventDefault(); void submitAddSource(event.currentTarget, target); });
    });
    state.root.querySelectorAll("[data-save-source]").forEach(button => button.addEventListener("click", () => void saveSource(button.closest("[data-source-key]"))));
    state.root.querySelectorAll("[data-source-image-policy-form]").forEach(form => form.addEventListener("submit", event => {
      event.preventDefault(); void saveSourceImagePolicy(event.currentTarget.closest("[data-source-key]"), event.currentTarget);
    }));
    state.root.querySelectorAll("[data-save-author]").forEach(button => button.addEventListener("click", () => void saveAuthor(button.closest("[data-author-key]"))));
    state.root.querySelectorAll("[data-add-author]").forEach(button => button.addEventListener("click", () => showAddAuthor(button.closest("[data-source-key]"))));
  }

  async function saveSource(container) {
    const policy = container.querySelector("[data-source-policy]").value;
    const enabled = container.querySelector("[data-source-enabled]").value === "true";
    if (policy === "auto_approve" && !confirm("Auto-approve is a broad editorial decision for FUTURE discoveries. Existing rows will not change. Continue?")) return;
    const output = container.querySelector("[data-source-message]");
    try { await request(`sources/${container.dataset.sourceKey}`, { method: "PUT", idempotent: "source", body: { publication_policy: policy, enabled } }); output.innerHTML = message("Source policy saved for future discovery.", "success"); }
    catch (error) { output.innerHTML = message(error.message, "error"); }
  }

  async function saveSourceImagePolicy(container, form) {
    const output = container.querySelector("[data-source-image-message]");
    const values = new FormData(form);
    const imagePolicy = String(values.get("image_policy") || "");
    const permissionBasis = String(values.get("permission_basis") || "").trim();
    const confirmed = values.get("confirm_local_copy_permitted") === "on";
    if (imagePolicy === "local_copy_permitted" && !permissionBasis) {
      output.innerHTML = message("Enter the source-wide permission, licence or other basis for retaining images locally.", "error"); return;
    }
    if (imagePolicy === "local_copy_permitted" && !confirmed) {
      output.innerHTML = message("Explicitly confirm the source-wide local-copy permission decision before saving.", "error"); return;
    }
    if (container.dataset.currentImagePolicy === "local_copy_permitted" &&
        imagePolicy !== "local_copy_permitted" &&
        !window.confirm("Changing this source away from local_copy_permitted immediately makes retained copies ineligible for delivery and Bluesky. R2 objects will not be automatically deleted. Continue?")) return;
    const button = form.querySelector("button[type='submit']");
    button.disabled = true;
    const body = { image_policy: imagePolicy,
      confirm_local_copy_permitted: imagePolicy === "local_copy_permitted" && confirmed };
    if (permissionBasis) body.permission_basis = permissionBasis;
    try {
      await request(`sources/${container.dataset.sourceKey}`, { method: "PUT",
        idempotent: "source_image_policy", body });
      output.innerHTML = message(imagePolicy === container.dataset.currentImagePolicy
        ? imagePolicy === "local_copy_permitted"
          ? "Source local-copy permission/basis evidence recorded."
          : "Source image policy is unchanged."
        : "Source image policy updated. Existing article policies were not changed.", "success");
      setTimeout(() => void renderSources(), 350);
    } catch (error) { button.disabled = false; output.innerHTML = message(error.message, "error"); }
  }

  async function saveAuthor(container) {
    const output = container.closest(".media-author-rules").querySelector("[data-source-message]") || container.closest(".media-source").querySelector("[data-source-message]");
    try { await request(`author-rules/${container.dataset.authorKey}`, { method: "PUT", idempotent: "author", body: { inclusion_policy: container.querySelector("[data-author-inclusion]").value, publication_policy: container.querySelector("[data-author-publication]").value, enabled: container.querySelector("[data-author-enabled]").value === "true" } }); if (output) output.innerHTML = message("Author rule saved for future discovery.", "success"); }
    catch (error) { if (output) output.innerHTML = message(error.message, "error"); else alert(error.message); }
  }

  function showAddAuthor(sourceContainer) {
    const target = sourceContainer.querySelector("[data-add-author-form]");
    target.innerHTML = `<form class="media-inline-form media-message" data-add-author-rule><label class="media-field"><span>Stable author key</span><input name="author_key" required placeholder="guardian:name-slug"></label><label class="media-field"><span>Display name</span><input name="display_name" required></label><label class="media-field media-field--grow"><span>Profile URL</span><input name="profile_url" type="url" required></label><label class="media-field"><span>Byline aliases (comma separated)</span><input name="aliases" required></label><button class="media-button media-button--primary">Add rule</button></form><p class="media-subtext">Guardian byline rules are supported. Adding a rule does not change source-wide policy.</p>`;
    target.querySelector("form")?.addEventListener("submit", event => { event.preventDefault(); void submitAddAuthor(event.currentTarget, sourceContainer.dataset.sourceKey, target); });
  }

  async function submitAddAuthor(form, sourceKey, target) {
    const values = new FormData(form);
    try { await request("author-rules", { method: "POST", idempotent: "author", body: { author_key: values.get("author_key"), source_key: sourceKey, display_name: values.get("display_name"), profile_url: values.get("profile_url"), profile_rss_url: null, profile_rss_route_key: null, inclusion_policy: "normal", publication_policy: "inherit_source", enabled: true, byline_aliases: String(values.get("aliases") || "").split(",").map(value => value.trim()).filter(Boolean) } }); target.innerHTML = message("Author rule added. It affects future discovery only.", "success"); setTimeout(() => void renderSources(), 350); }
    catch (error) { target.insertAdjacentHTML("afterbegin", message(error.message, "error")); }
  }

  async function submitAddSource(form, target) {
    const values = Object.fromEntries(new FormData(form));
    try { await request("sources", { method: "POST", idempotent: "source", body: values }); target.innerHTML = message("Disabled source definition created. It is not scheduled or trusted.", "success"); setTimeout(() => void renderSources(), 350); }
    catch (error) { target.insertAdjacentHTML("afterbegin", message(error.message, "error")); }
  }

  function d1Today() { return new Date().toISOString().slice(0, 10); }
  function d1DailyKey() { return `${d1Today()}:${d1.days}`; }
  function d1QueryKey() { return `${d1DailyKey()}:${d1.day}`; }
  function d1Number(value) { return typeof value === "number" ? value.toLocaleString("en-GB", { maximumFractionDigits: 2 }) : "Unknown"; }
  function d1Status(usage) {
    if (!usage || usage.status === "unavailable") return "Unavailable";
    const age = Date.now() - Date.parse(usage.retrieved_at);
    return usage.status === "stale" || age >= 900000 ? "Stale" : usage.status === "fresh" ? "Fresh" : "Cached";
  }
  function d1Error(code) {
    return ({ NOT_CONFIGURED: "Media analytics settings are missing or invalid.", INVALID_ALLOWANCES: "Invalid optional D1 allowance settings: limits must be positive integers and thresholds must satisfy 0 < warning < critical ≤ 100.", DATABASE_NOT_CONFIGURED: "The Media database identity is missing or invalid.",
      OUTSIDE_RETENTION: "This day is outside the account’s available query retention.", REFRESH_RATE_LIMITED: "Refresh is temporarily limited. Wait a minute before trying again.",
      ANALYTICS_ACCESS_DENIED: "Read-only account analytics access was denied.", ANALYTICS_REJECTED: "Cloudflare rejected the analytics request. Check account permissions and supported fields.",
      DATASET_UNAVAILABLE: "The required analytics dataset or fields are unavailable for this account.",
      UNSUPPORTED_WINDOW: "The account’s analytics limits do not support this bounded request." })[code] || "Cloudflare analytics is unavailable. Try again later.";
  }
  function d1Quota(usage, row, metric, thresholds) {
    const limit = usage.daily_limits?.[metric], consumed = row?.[metric];
    if (!(limit > 0)) return `<span class="media-subtext">Daily allowance unavailable.</span>`;
    if (typeof consumed !== "number") return `<span class="media-subtext">Daily allowance ${esc(d1Number(limit))}; consumption unknown.</span>`;
    const percent = consumed / limit * 100;
    const level = thresholds && percent >= thresholds.critical ? "critical" : thresholds && percent >= thresholds.warning ? "warning" : "normal";
    return `<div class="media-d1-quota media-d1-quota--${level}"><span>${esc(d1Number(percent))}% of ${esc(d1Number(limit))} daily allowance${level === "normal" ? "" : ` · ${level}`}</span>
      <progress max="100" value="${Math.min(percent, 100)}" aria-label="Media ${metric === "rows_read" ? "rows read" : "rows written"} daily allowance">${esc(d1Number(percent))}%</progress></div>`;
  }
  function d1Summary(usage, data) {
    const row = usage.rows?.find(item => item.date === d1.day);
    return `<section class="media-card"><h3>UK AQ Media · selected day</h3><p>${esc(d1.day)} UTC${d1.day === data.today ? " · today / partial" : ""} · ${d1Status(usage)}</p>
      ${usage.error ? message(d1Error(usage.error), "error") : ""}
      ${row && row.status !== "available" ? message(row.status === "outside_retention" ? "Outside provider retention; usage unknown." : "No daily data returned; usage unknown.") : ""}
      <dl class="media-d1-stats"><div><dt>Rows read</dt><dd>${esc(d1Number(row?.rows_read))}</dd></div><div><dt>Rows written</dt><dd>${esc(d1Number(row?.rows_written))}</dd></div>
      <div><dt>Read queries</dt><dd>${esc(d1Number(row?.read_queries))}</dd></div><div><dt>Write queries</dt><dd>${esc(d1Number(row?.write_queries))}</dd></div></dl>
      <p>Rows read</p>${d1Quota(usage, row, "rows_read", usage.thresholds)}<p>Rows written</p>${d1Quota(usage, row, "rows_written", usage.thresholds)}
      <p class="media-subtext">Cloudflare D1 Free-plan allowances. Source: Cloudflare account analytics. Last successful retrieval: ${esc(formatUtcDateTime(usage.retrieved_at))}.</p></section>`;
  }
  function d1Graph(data) {
    const usage = data.usage;
    const metricLabel = d1.metric === "rows_read" ? "Rows read" : "Rows written";
    const values = usage.rows.map(row => row[d1.metric]).filter(value => typeof value === "number");
    const max = Math.max(1, ...values);
    const x = index => 74 + index * 720 / Math.max(1, data.dates.length - 1);
    const y = value => 210 - value / max * 180;
    let path = "", connected = false;
    const points = data.dates.map((date, index) => {
      const row = usage.rows.find(item => item.date === date), value = row?.[d1.metric];
      if (typeof value !== "number") { connected = false; return ""; }
      path += `${connected ? "L" : "M"}${x(index).toFixed(2)},${y(value).toFixed(2)} `; connected = true;
      return `<circle cx="${x(index)}" cy="${y(value)}" r="3"><title>Media · ${date} UTC${row.partial ? " / partial" : ""}: ${esc(d1Number(value))}</title></circle>`;
    }).join("");
    return `<figure class="media-d1-figure"><svg viewBox="0 0 830 260" role="img" aria-labelledby="media-d1-chart-title media-d1-chart-desc">
      <title id="media-d1-chart-title">${metricLabel} per UTC day, current Media account</title><desc id="media-d1-chart-desc">Missing days break the line. Today is partial. The daily data table below provides all values.</desc>
      ${[0, 0.5, 1].map(ratio => `<line x1="74" x2="794" y1="${y(max * ratio)}" y2="${y(max * ratio)}" class="media-d1-grid"/><text x="66" y="${y(max * ratio) + 4}" text-anchor="end">${esc(new Intl.NumberFormat("en-GB", { notation: "compact" }).format(max * ratio))}</text>`).join("")}
      <g class="media-d1-series"><path d="${path}"/>${points}</g><text x="74" y="242">${data.dates[0]}</text><text x="794" y="242" text-anchor="end">${data.today} / partial</text></svg>
      <figcaption>Media · ${metricLabel}. Gaps mean unknown usage.</figcaption></figure>`;
  }
  function d1DailyTable(data) {
    const usage = data.usage;
    return `<details><summary>Daily data · ${data.days} UTC days</summary><div class="media-table-wrap"><table class="media-table"><caption>Current Media account’s D1 usage; Unknown is distinct from zero.</caption>
      <thead><tr><th scope="col">UTC day</th><th scope="col">Rows read</th><th scope="col">Rows written</th><th scope="col">Read queries</th><th scope="col">Write queries</th><th scope="col">Availability</th></tr></thead><tbody>
      ${data.dates.slice().reverse().map(date => {
        const row = usage.rows.find(item => item.date === date);
        return `<tr><th scope="row">${date}${date === data.today ? " / partial" : ""}</th>${["rows_read", "rows_written", "read_queries", "write_queries"].map(field => `<td>${esc(d1Number(row?.[field]))}</td>`).join("")}
          <td>${esc(row?.status === "outside_retention" ? "Outside retention" : row?.status === "available" ? d1Status(usage) : "Missing / unavailable")}</td></tr>`;
      }).join("")}</tbody></table></div></details>`;
  }
  function d1QuerySection(data) {
    const key = d1QueryKey(), result = d1.queries.get(key), usage = result?.usage;
    return `<section class="media-card"><h3>Top D1 Queries</h3><p>The five most expensive query shapes in the configured Media database, ranked by rows read. Query text is replaced with safe fingerprints. Insights load only on request.</p>
      <div class="media-toolbar"><button class="media-button" data-d1-queries${d1.loading.has(key) ? " disabled" : ""}>${d1.loading.has(key) ? "Loading…" : usage ? "Refresh Top D1 Queries" : "Load Top D1 Queries"}</button></div>
      <p>${esc(d1.day)} UTC${d1.day === data.today ? " · today / partial" : ""}</p>
      ${d1.errors.has(key) ? message(d1.errors.get(key), "error") : ""}${usage?.error ? message(d1Error(usage.error), "error") : ""}
      ${usage ? `<p>${d1Status(usage)} · Last successful retrieval: ${esc(formatUtcDateTime(usage.retrieved_at))}</p>` : ""}
      ${usage && usage.status !== "unavailable" ? `<div class="media-table-wrap"><table class="media-table"><thead><tr><th>Query shape</th><th>Executions</th><th>Total rows read</th><th>Average reads / execution</th><th>Rows written</th></tr></thead><tbody>
        ${usage.rows.length ? usage.rows.map(row => `<tr><td><code>${esc(row.description)}</code></td>${["executions", "rows_read", "average_rows_read", "rows_written"].map(field => `<td>${esc(d1Number(row[field]))}</td>`).join("")}</tr>`).join("") : '<tr><td colspan="5">No query insights returned for this day; this does not establish zero usage.</td></tr>'}
      </tbody></table></div>` : ""}</section>`;
  }
  function renderD1Usage() {
    if (state.tab !== "d1-usage") return;
    const key = d1DailyKey(), data = d1.daily.get(key);
    if (data && !data.dates.includes(d1.day)) d1.day = data.today;
    setView(`<div class="media-d1"><section class="media-card"><h3>D1 Usage</h3><p>Cloudflare analytics for this dashboard’s configured Media account. Daily totals include all D1 databases in that account; query insights cover its configured Media database.</p>
      <div class="media-toolbar"><label class="media-field"><span>History</span><select data-d1-days>${["7", "30", "90"].map(days => `<option value="${days}"${days === d1.days ? " selected" : ""}>Last ${days} UTC days</option>`).join("")}</select></label>
      <label class="media-field"><span>Trend metric</span><select data-d1-metric><option value="rows_read"${d1.metric === "rows_read" ? " selected" : ""}>Rows read</option><option value="rows_written"${d1.metric === "rows_written" ? " selected" : ""}>Rows written</option></select></label>
      ${data ? `<label class="media-field"><span>Summary and query UTC day</span><select data-d1-day>${data.dates.slice().reverse().map(date => `<option value="${date}"${date === d1.day ? " selected" : ""}>${date}${date === data.today ? " / partial" : ""}</option>`).join("")}</select></label>` : ""}
      <button class="media-button" data-d1-refresh${d1.loading.has(key) ? " disabled" : ""}>${d1.loading.has(key) ? "Loading…" : "Refresh"}</button></div>
      <p class="media-subtext">Cloudflare adaptive analytics can be delayed or sampled. Percentages are advisory estimates. Older days may fall outside provider retention. Server cache: about 15 minutes; manual refresh: at most once per minute.</p>
      ${d1.errors.has(key) ? message(d1.errors.get(key), "error") : ""}</section>
      ${data ? `${d1Summary(data.usage, data)}<section class="media-card">${d1Graph(data)}${d1DailyTable(data)}</section>${d1QuerySection(data)}` : message(d1.loading.has(key) ? "Loading D1 analytics…" : "D1 Usage unavailable.")}</div>`);
    state.root.querySelector("[data-d1-days]")?.addEventListener("change", event => { d1.days = event.target.value; renderD1Usage(); if (!d1.daily.has(d1DailyKey())) void loadD1Usage(false); });
    state.root.querySelector("[data-d1-metric]")?.addEventListener("change", event => { d1.metric = event.target.value; renderD1Usage(); });
    state.root.querySelector("[data-d1-day]")?.addEventListener("change", event => { d1.day = event.target.value; renderD1Usage(); });
    state.root.querySelector("[data-d1-refresh]")?.addEventListener("click", () => void loadD1Usage(true));
    state.root.querySelector("[data-d1-queries]")?.addEventListener("click", () => void loadD1Usage(d1.queries.has(d1QueryKey()), true));
  }
  async function loadD1Usage(refresh, queries = false) {
    const key = queries ? d1QueryKey() : d1DailyKey();
    if (d1.loading.has(key)) return;
    const gate = queries ? "queries" : "daily";
    if (refresh && Date.now() - (d1.lastRefresh.get(gate) || 0) < 60000) {
      d1.errors.set(key, "Wait a minute before refreshing again."); renderD1Usage(); return;
    }
    if (refresh) d1.lastRefresh.set(gate, Date.now());
    d1.loading.add(key); d1.errors.delete(key); renderD1Usage();
    const params = new URLSearchParams({ days: d1.days, view: queries ? "queries" : "daily" });
    if (queries) params.set("day", d1.day);
    if (refresh) params.set("refresh", "1");
    try {
      const response = await fetch(`/api/media/d1-usage?${params}`, { cache: "no-store", credentials: "same-origin" });
      const data = await response.json().catch(() => null);
      if (!response.ok) throw new Error(String(data?.error?.message || "D1 Usage is unavailable. Check your administrative Access session."));
      if (!data || !data.usage || !Array.isArray(data.usage.rows) || !Array.isArray(data.dates)) throw new Error("Invalid D1 analytics response.");
      const target = queries ? d1.queries : d1.daily;
      if (target.size >= 32) target.delete(target.keys().next().value);
      target.set(key, data);
    } catch (error) {
      // A failed request must not leave old values looking current, especially after auth expiry.
      (queries ? d1.queries : d1.daily).delete(key);
      d1.errors.set(key, error.message);
    } finally { d1.loading.delete(key); renderD1Usage(); }
  }

  function mount(container, options = {}) {
    if (!container) return;
    state.root = container;
    state.apiBase = String(options.apiBaseUrl || "/api").replace(/\/+$/, "");
    if (!container.querySelector(".media-dashboard")) {
      container.innerHTML = `<div class="media-dashboard"><section class="media-header"><h2>Media</h2><p>Editorial administration for authoritative UK AQ Media D1.</p><p>Daily and Immediate emails only include articles published within 7 days of approval.</p><nav class="media-mini-nav" role="tablist" aria-label="Media sections">${TABS.map(tab => `<button type="button" data-media-tab="${tab}" role="tab" aria-selected="${tab === state.tab}" class="${tab === state.tab ? "is-active" : ""}">${TAB_LABELS[tab]}</button>`).join("")}</nav></section><div data-media-health aria-live="polite"></div><div data-media-view></div></div>`;
      container.querySelectorAll("[data-media-tab]").forEach(button => button.addEventListener("click", () => setTab(button.dataset.mediaTab)));
    }
    setTab(state.tab);
    void refreshMediaHealth();
  }

  window.UKAQMediaDashboard = { mount, refresh: () => setTab(state.tab) };
})();

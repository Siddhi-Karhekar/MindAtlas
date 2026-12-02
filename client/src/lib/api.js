// Dev: the API runs separately on :4000. Production build: the API serves
// this client itself, so a same-origin relative path is all that's needed.
// Set VITE_API_BASE at build time only if the API lives on another domain.
const API_BASE =
  import.meta.env.VITE_API_BASE || (import.meta.env.DEV ? "http://localhost:4000/api" : "/api");

// THE SESSION. Signing in puts the session in a cookie the browser keeps and
// sends by itself, and that page scripts cannot read (HttpOnly) - so a script
// injected into the page cannot steal it. Nothing about the session is kept
// in localStorage.
//
// Some browsers refuse a cookie from an API on a different address than the
// page (the web client and the API hosted separately). There the token from
// the sign-in answer is used instead, held in this variable only: it lasts
// until the page is reloaded, and the student signs in again after that.
// lib/AuthContext.jsx decides which of the two is in use.
let memoryToken = null;
export const setMemoryToken = (token) => {
  memoryToken = token || null;
};
export const hasMemoryToken = () => Boolean(memoryToken);

// The token of a session started before this change, when it was kept in
// localStorage. Returned once and removed for good.
export function takeLegacyToken() {
  try {
    const token = localStorage.getItem("mindatlas_token");
    localStorage.removeItem("mindatlas_token");
    return token;
  } catch {
    return null;
  }
}

// Told when the server says the session is over (expired, password changed,
// account gone), so the app can go back to the sign-in page from wherever it is.
let onSignedOut = () => {};
export const setSignedOutHandler = (fn) => {
  onSignedOut = fn;
};

/** An error from the API: `status` is the HTTP status, `code` a short machine name when the server gave one. */
class ApiError extends Error {
  constructor(message, status, code, data = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data; // the whole answer, for errors that carry more (e.g. which attempt)
  }
}

function authHeaders(cookieOnly) {
  return memoryToken && !cookieOnly ? { Authorization: `Bearer ${memoryToken}` } : {};
}

// How long to wait for an answer before giving up, so a request lost on the
// way (a sleeping server, a dropped mobile connection) never leaves a button
// stuck on "Saving…". Long jobs pass their own: reading an uploaded file,
// building a test, and marking a submitted test (theory answers marked by
// the LLM can take a few minutes; if the wait runs out, the results page
// carries on waiting for the marks).
// An upload of a long document on the free hosting plan (about 0.1 CPU) can
// take minutes: every subtopic is saved and linked before the server answers.
// 300 s stays inside the server's own request limit (REQUEST_TIMEOUT_SECONDS,
// 330 s by default), so the server never drops a request the browser is
// still waiting for.
const WAIT_MS = 45_000;
export const LONG_WAIT_MS = { upload: 300_000, build: 150_000, submit: 300_000 };

async function request(path, { method = "GET", body, isForm = false, cookieOnly = false, quiet = false, timeoutMs = WAIT_MS } = {}) {
  const headers = authHeaders(cookieOnly);
  if (body && !isForm) headers["Content-Type"] = "application/json";

  let res;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      credentials: "include", // send the session cookie, also to an API on another address
      body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    // no answer at all: no status, so callers treat it as a connection problem
    throw new ApiError(
      err?.name === "TimeoutError" ? "The server took too long to answer - please try again." : "Could not reach the server - check your connection.",
      undefined,
      err?.name === "TimeoutError" ? "timeout" : "offline"
    );
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && !quiet && !path.startsWith("/auth/")) onSignedOut();
    throw new ApiError(data.error || `Request failed (${res.status})`, res.status, data.code, data);
  }
  return data;
}

// The name the server gave a download: the UTF-8 one if present, else the plain one.
function fileNameFrom(disposition) {
  const header = String(disposition || "");
  const utf8 = header.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8) {
    try {
      return decodeURIComponent(utf8[1]);
    } catch {
      // fall through to the plain name
    }
  }
  return header.match(/filename="([^"]+)"/i)?.[1] || "";
}

// A download: the answer is the file itself, not JSON. Returns { blob, fileName }.
// `body` makes it a POST, for a file built from what the page sends.
async function download(path, { body } = {}) {
  const headers = authHeaders(false);
  if (body) headers["Content-Type"] = "application/json";
  const res = await fetch(`${API_BASE}${path}`, {
    method: body ? "POST" : "GET",
    headers,
    credentials: "include",
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) onSignedOut();
    throw new ApiError(data.error || `Download failed (${res.status})`, res.status, data.code);
  }
  return { blob: await res.blob(), fileName: fileNameFrom(res.headers.get("Content-Disposition")) };
}

// format ("pdf" | "docx") and the student's time zone, for the date on the first page
function exportQuery(format) {
  let tz = "";
  try {
    tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    // no time zone: the server uses UTC
  }
  return `format=${encodeURIComponent(format)}${tz ? `&tz=${encodeURIComponent(tz)}` : ""}`;
}

export const api = {
  // What the sign-in pages need first: a challenge for the sign-up form,
  // whether this server sends email, the password length rule.
  authConfig: () => request("/auth/config"),
  // `challenge` comes from authConfig; `website` is the hidden field people leave empty
  register: (email, password, { challenge, website = "" } = {}) =>
    request("/auth/register", { method: "POST", body: { email, password, challenge, website } }),
  login: (email, password) => request("/auth/login", { method: "POST", body: { email, password } }),
  logout: () => request("/auth/logout", { method: "POST" }),
  // `cookieOnly`: ask without the in-memory token, to learn whether the cookie alone signs us in
  me: ({ cookieOnly = false } = {}) => request("/auth/me", { cookieOnly, quiet: true }),
  // moves a session held as a token into the cookie
  adoptSession: () => request("/auth/session", { method: "POST" }),
  verifyEmail: (token) => request("/auth/verify-email", { method: "POST", body: { token } }),
  resendVerification: () => request("/auth/resend-verification", { method: "POST" }),
  forgotPassword: (email) => request("/auth/forgot", { method: "POST", body: { email } }),
  resetPassword: (token, password) => request("/auth/reset", { method: "POST", body: { token, password } }),
  changePassword: (currentPassword, newPassword) =>
    request("/auth/password", { method: "POST", body: { currentPassword, newPassword } }),
  // removes the account and everything in it; the password is asked for again
  deleteAccount: (password) => request("/auth/me", { method: "DELETE", body: { password } }),

  listSubjects: () => request("/subjects"),
  // the home page: every subject with its counts and newest note (noteCount, edgeCount, linkedPct, latest)
  subjectSummaries: () => request("/subjects/summary"),
  createSubject: (name, group) => request("/subjects", { method: "POST", body: group ? { name, group } : { name } }),
  deleteSubject: (subjectId) => request(`/subjects/${subjectId}`, { method: "DELETE" }),
  // rename a subject, or move it to a folder (a semester); group "" takes it out
  updateSubject: (subjectId, fields) => request(`/subjects/${subjectId}`, { method: "PATCH", body: fields }),
  // the home page's revision card: streak of days with a finished test, topics to revise
  // the admin page (only for accounts in the server's ADMIN_USER_IDS)
  adminOverview: () => request("/admin/overview"),
  adminReports: () => request("/admin/reports"),
  adminFindUser: (email) => request("/admin/users/find", { method: "POST", body: { email } }),
  adminSuspend: (userId, suspended, reason) => request(`/admin/users/${userId}/suspend`, { method: "POST", body: { suspended, reason } }),
  getRevision: () => request(`/revision?tz=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC")}`),

  listNotes: (subjectId) => request(`/subjects/${subjectId}/notes`),
  createNote: (subjectId, { title, content }) =>
    request(`/subjects/${subjectId}/notes`, { method: "POST", body: { title, content } }),
  // Uploads any supported file (PDF, Word, PowerPoint, text, image). A long
  // document with subtopics is split into a parent note plus one child note
  // per subtopic unless `split` is false.
  uploadNoteImage: (subjectId, file, title, { split = true } = {}) => {
    const form = new FormData();
    form.append("file", file);
    if (title) form.append("title", title);
    form.append("split", split ? "true" : "false");
    return request(`/subjects/${subjectId}/notes`, { method: "POST", body: form, isForm: true, timeoutMs: LONG_WAIT_MS.upload });
  },
  // Reads a file and reports the subtopics it would be split into, saving nothing.
  previewUpload: (subjectId, file) => {
    const form = new FormData();
    form.append("file", file);
    return request(`/subjects/${subjectId}/notes/preview`, { method: "POST", body: form, isForm: true, timeoutMs: LONG_WAIT_MS.upload });
  },

  // One note. getNote also returns `editText`: the note as editable text.
  getNote: (noteId) => request(`/notes/${noteId}`),
  // `content` is the edited text; keywords and links are recomputed from it.
  updateNote: (noteId, { title, content }) => request(`/notes/${noteId}`, { method: "PATCH", body: { title, content } }),
  // A split document takes its subtopics with it.
  deleteNote: (noteId) => request(`/notes/${noteId}`, { method: "DELETE" }),
  // the student's own key terms for a note: { add: [term], remove: [term] }, replacing what was set
  setKeyTerms: (noteId, marks) => request(`/notes/${noteId}/key-terms`, { method: "PUT", body: marks }),
  // one change on the formatted note: { op: "delete" | "insert" | "edit" | "unbold", ... }
  // (server/src/services/noteLines.js)
  editNoteLine: (noteId, edit) => request(`/notes/${noteId}/lines`, { method: "PATCH", body: edit }),

  // A formatted file to keep or print. For a document that was split into
  // subtopics, exportNote gives the whole document.
  exportNote: (noteId, format) => download(`/notes/${noteId}/export?${exportQuery(format)}`),
  exportSubject: (subjectId, format) => download(`/subjects/${subjectId}/export?${exportQuery(format)}`),

  getGraph: (subjectId) => request(`/subjects/${subjectId}/graph`),
  // action: "remove" (the student says this link is wrong) or "restore"
  correctEdge: (edgeId, action) => request(`/graph/edges/${edgeId}/correct`, { method: "POST", body: { action } }),
  getKeywordMap: (noteId) => request(`/graph/notes/${noteId}/keyword-map`),
  // The graph or a keyword map as a PDF. The graph sends where its nodes are
  // drawn ({ positions: { id: [x, y] }, colorBy }); the map, its open keyword.
  exportGraph: (subjectId, layout) => download(`/subjects/${subjectId}/graph/export?${exportQuery("pdf")}`, { body: layout }),
  exportKeywordMap: (noteId, keyword) => download(`/graph/notes/${noteId}/keyword-map/export?${exportQuery("pdf")}`, { body: { keyword } }),

  listTests: (subjectId) => request(`/subjects/${subjectId}/tests`),
  // the test with its questions, attempts and results (mastery is kept)
  deleteTest: (testId) => request(`/tests/${testId}`, { method: "DELETE" }),
  createTest: (subjectId, { title, noteIds, mcqCount, theoryCount, marksPerQuestion, theoryMarks, negativeMarks, sectioned, durationMinutes }) =>
    request(`/subjects/${subjectId}/tests`, {
      method: "POST",
      body: { title, noteIds, mcqCount, theoryCount, marksPerQuestion, theoryMarks, negativeMarks, sectioned, durationMinutes },
      timeoutMs: LONG_WAIT_MS.build,
    }),

  // Starts an attempt, or carries on the one already open on this test
  // (`resumed`), or says its time ran out (`expired`). startOver: begin
  // again after an expired attempt.
  startAttempt: (testId, { startOver = false } = {}) =>
    request(`/tests/${testId}/attempts`, { method: "POST", body: startOver ? { startOver: true } : undefined }),
  submitResponse: (attemptId, { questionId, answer }) =>
    request(`/attempts/${attemptId}/responses`, { method: "POST", body: { questionId, answer } }),
  // timedOut: the page's countdown reached zero (the server checks the clock itself)
  submitAttempt: (attemptId, { timedOut = false } = {}) =>
    request(`/attempts/${attemptId}/submit`, { method: "POST", body: timedOut ? { timedOut: true } : undefined, timeoutMs: LONG_WAIT_MS.submit }),
  getFeedback: (attemptId) => request(`/attempts/${attemptId}/feedback`),
  getReview: (attemptId) => request(`/attempts/${attemptId}/review`),
  // Pictures on a theory answer (handwritten working, formulas, diagrams):
  // added one at a time while the question is the one being answered
  uploadAnswerImage: (attemptId, questionId, blob, name = "answer.jpg") => {
    const form = new FormData();
    form.append("image", blob, name);
    return request(`/attempts/${attemptId}/questions/${questionId}/images`, { method: "POST", body: form, isForm: true, timeoutMs: 60_000 });
  },
  listAnswerImages: (attemptId, questionId) => request(`/attempts/${attemptId}/questions/${questionId}/images`),
  deleteAnswerImage: (attemptId, imageId) => request(`/attempts/${attemptId}/images/${imageId}`, { method: "DELETE" }),
  // the picture itself, fetched with the session (an <img src> to the API
  // would not carry it everywhere), as a Blob for an object URL
  answerImageBlob: async (imageId) => (await download(`/answer-images/${imageId}`)).blob,
  remarkAnswer: (attemptId, questionId, reason) =>
    request(`/attempts/${attemptId}/questions/${questionId}/remark`, { method: "POST", body: { reason }, timeoutMs: 90_000 }),
  reportQuestion: (questionId, { reason, comment, attemptId }) =>
    request(`/questions/${questionId}/report`, { method: "POST", body: { reason, comment, attemptId } }),
  // undo a report or an "invalid" mark
  unreportQuestion: (questionId) => request(`/questions/${questionId}/report`, { method: "DELETE" }),

  getProgress: (subjectId) => request(`/subjects/${subjectId}/progress`),

  // admin page, continued: health, usage, accounts, the admin log, and acting on reports
  adminHealth: () => request("/admin/health"),
  adminUsage: () => request("/admin/usage"),
  adminUsers: () => request("/admin/users"),
  adminLog: () => request("/admin/log"),
  adminReviewQuestion: (questionId, status, note) => request(`/admin/questions/${questionId}/review`, { method: "POST", body: { status, note } }),
  adminRetireQuestion: (questionId, retired, reason) => request(`/admin/questions/${questionId}/retire`, { method: "POST", body: { retired, reason } }),
};

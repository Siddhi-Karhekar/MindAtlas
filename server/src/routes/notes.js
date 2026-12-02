import { findOwnedSubject } from "../models/Subject.js";
import { createNote, findNotesByOwner, findNotesBySubject, isSplitParent, setChildCount, updateNote } from "../models/Note.js";
import { buildConceptsForNotes } from "../services/testEngine.js";
import { requireAuth } from "../middleware/auth.js";
import { safeRouter } from "../middleware/safeRouter.js";
import { LIMITS, text } from "../middleware/validate.js";
import { uploadSingle } from "../middleware/upload.js";
import { once } from "../middleware/once.js";
import { MAX_UPLOAD_TEXT, envNumber, uploadMaxMb } from "../config.js";
import { markActivity } from "../models/User.js";
import { extractTextFromImage } from "../services/ocr.js";
import { blocksFromOcrLines, classifyUpload, titleFromFilename } from "../services/documentText.js";
import { extractInWorker } from "../services/extractInWorker.js";
import { blocksFromPlainText, countWords, normalizeContent, segmentDocument } from "../services/documentStructure.js";
import { computeTfidf, tokenSet } from "../services/tfidf.js";
import { updateGraphForNote } from "../services/graphEngine.js";
import { publicNote, withKeyTerms } from "../services/noteView.js";
import { checkUploadContent } from "../services/uploadCheck.js";
import { suggestInBackground } from "../services/aiKeyTerms.js";
import { withSyllabus } from "../services/keyTermSignals.js";

const router = safeRouter();
router.use(requireAuth);

const UNSUPPORTED =
  "unsupported file type - upload a PDF, Word (.docx), PowerPoint (.pptx), text/markdown file or an image";
// The pre-2007 Office formats are a different, binary file format that the
// readers here cannot open - say how to fix it rather than "unsupported".
const LEGACY_OFFICE = {
  ".doc": "old Word files (.doc) can't be read - open it in Word and use Save As > Word Document (.docx), then upload that",
  ".ppt": "old PowerPoint files (.ppt) can't be read - open it in PowerPoint and use Save As > PowerPoint Presentation (.pptx), then upload that",
};
const NO_SPLIT = { sections: [], method: "none", docTitle: null };

/**
 * Read an uploaded file into { content, sourceType, ocrFailed, blocks }.
 * Throws an Error with a student-safe message on anything unreadable.
 */
async function readUpload(file) {
  const kind = classifyUpload(file);
  if (!kind) {
    const ext = (String(file.originalname || "").match(/\.[a-z0-9]+$/i)?.[0] || "").toLowerCase();
    throw new Error(LEGACY_OFFICE[ext] || UNSUPPORTED);
  }
  const read = await readUploadOfKind(file, kind);
  if (read.content.length > MAX_UPLOAD_TEXT) {
    throw new Error(`this file has too much text for one note (about ${countWords(read.content).toLocaleString("en-GB")} words) - upload it in parts`);
  }
  return read;
}


async function readUploadOfKind(file, kind) {
  if (kind === "image") {
    // the file has to BE a picture, and of a size that is safe to decode
    await checkUploadContent(file, kind);
    // scanned / photographed notes: read with OCR.
    const { text, ocrFailed, lines, confidence } = await extractTextFromImage(file.buffer);
    if (!text) {
      throw new Error(
        ocrFailed
          ? "could not read this image - it may be damaged, or text recognition is unavailable right now"
          : "no readable text found in this image - try a sharper, well-lit photo, or type the note instead"
      );
    }
    // The page's structure is rebuilt from where OCR found each line and how
    // tall it is; the note's text is that rebuilt version, so a heading is a
    // line of its own and a wrapped sentence is whole again.
    const page = lines?.length ? blocksFromOcrLines(lines) : null;
    if (page?.text) return { kind, content: page.text, sourceType: "image", ocrFailed, ocrConfidence: confidence ?? null, blocks: page.blocks };
    return { kind, content: text, sourceType: "image", ocrFailed, ocrConfidence: confidence ?? null, blocks: blocksFromPlainText(text, { ocr: true }) };
  }
  // Checked (is it what its name says, is it safe to open) and read on a
  // thread of its own, under a time limit: see services/extractInWorker.js.
  const { text, blocks } = await extractInWorker(file, kind);
  if (!text) {
    throw new Error(
      kind === "pdf"
        ? "no readable text found in this file (if it is a scanned PDF, upload the pages as images instead)"
        : "no readable text found in this file - it is empty"
    );
  }
  return { kind, content: text, sourceType: "file", ocrFailed: false, blocks };
}

// POST /api/subjects/:id/notes/preview - read an uploaded file and report how
// it WOULD be split, without saving anything. Lets the upload screen show the
// detected subtopics before the student commits.
router.post("/:id/notes/preview", uploadSingle("file", uploadMaxMb), async (req, res) => {
  const subject = await findOwnedSubject(req.params.id, req.user.id);
  if (!subject) return res.status(404).json({ error: "subject not found" });
  if (!req.file) return res.status(400).json({ error: "attach a file to preview" });

  let read;
  try {
    read = await readUpload(req.file);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  let seg = read.blocks ? segmentDocument(read.blocks) : NO_SPLIT;
  // a photo is only split where it has real headings, never into even parts
  if (read.sourceType !== "file" && seg.method === "chunks") seg = NO_SPLIT;
  res.json({
    kind: read.kind,
    title:
      (seg.sections.length >= 2 && seg.docTitle) || titleFromFilename(req.file.originalname) || req.file.originalname,
    detectedTitle: seg.docTitle,
    words: countWords(read.content),
    splitMethod: seg.method,
    sections: seg.sections.map((s) => ({
      title: s.title,
      group: s.group,
      path: s.path || [],
      words: countWords(s.text),
      excerpt: s.text.slice(0, 160),
    })),
  });
});

// POST /api/subjects/:id/notes
// Accepts either JSON { title, content } for a typed note, or a
// multipart/form-data upload with a `file` field: an image (read with OCR) or an
// existing document - PDF, .docx, .pptx, .txt/.md (text is extracted directly).
//
// A long document with detectable subtopics (headings, slide titles, or - as a
// fallback - evenly sized parts) is saved as one parent note plus a child note
// per subtopic. Send the form field split=false to keep it as a single note.
const storageLimit = (name, fallback) => Math.max(1, envNumber(name, fallback));

router.post("/:id/notes", uploadSingle("file", uploadMaxMb), once(), async (req, res) => {
  const subject = await findOwnedSubject(req.params.id, req.user.id);
  if (!subject) return res.status(404).json({ error: "subject not found" });

  const body = req.body || {};
  let title = text(body.title, "title", { required: false, max: LIMITS.title });
  let content = req.file ? "" : text(body.content, "content", { required: false, max: LIMITS.noteText, trim: false });
  const userTitle = Boolean(title);
  let sourceType = "typed";
  let ocrFailed = false;
  let ocrConfidence = null;
  let blocks = null;
  const wantSplit = String(req.body?.split ?? "true").toLowerCase() !== "false";

  if (req.file) {
    try {
      ({ content, sourceType, ocrFailed, ocrConfidence = null, blocks } = await readUpload(req.file));
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    title = (title || titleFromFilename(req.file.originalname) || req.file.originalname).slice(0, LIMITS.title);
  }

  if (!title || !title.trim()) return res.status(400).json({ error: "title is required" });

  // Storage per student. Only the text of notes is kept (never the uploaded
  // file), so the cost is small, but it grows every month and must have a
  // ceiling: a full library refuses new notes, and says how to make room.
  const owned = (await findNotesByOwner(req.user.id)).filter((n) => !isSplitParent(n));
  const used = owned.reduce((n, x) => n + (x.rawText?.length || 0), 0);
  if (owned.length >= storageLimit("NOTES_MAX_PER_STUDENT", 2000) || used + (content?.length || 0) > storageLimit("NOTES_MAX_CHARS_PER_STUDENT", 30_000_000)) {
    return res.status(413).json({
      error: "your library is full - delete notes you no longer need to make room for new ones",
      code: "library_full",
    });
  }

  if (!content || !content.trim()) {
    return res.status(400).json({
      error: ocrFailed
        ? "OCR could not read this image (see ocrFailed) and no typed content was provided"
        : "content is required",
    });
  }

  // Typed notes can be long, structured documents too (pasted lecture notes
  // with markdown headings), so they go through the same splitter.
  // Only real headings split a typed note or a photo, though - never the
  // evenly-sized "parts" fallback, which would be a surprise for text the
  // student wrote. The blocks are needed either way: they are what the note's
  // formatted `content` is built from.
  if (!blocks && content) blocks = blocksFromPlainText(content);
  let seg = wantSplit && blocks ? segmentDocument(blocks) : NO_SPLIT;
  if (sourceType !== "file" && seg.method === "chunks") seg = NO_SPLIT;
  // A file name like "unit3_final_v2" makes a worse title than the heading the
  // document gives itself, so an untitled upload uses its own title if found.
  if (req.file && !userTitle && seg.docTitle && seg.sections.length >= 2) title = seg.docTitle.slice(0, LIMITS.title);

  // Split parents are containers whose text duplicates their children's, so
  // they are left out of both the TF-IDF corpus (it would double-count every
  // term) and the similarity comparison.
  const existingNotes = (await findNotesBySubject(subject._id)).filter((n) => !isSplitParent(n));
  const corpus = existingNotes.map((n) => n.rawText);
  // Linking compares against every note the student owns, not just this
  // subject's: graphEngine links same-subject pairs and applies a stricter
  // rule to notes from other subjects (cross-subject disambiguation).
  const ownerNotes = await findNotesByOwner(req.user.id);
  // Same-subject links only, as before - the subject page's "N new links to
  // related notes" message counts links within this subject.
  const countLinks = (edges) => ({
    edgesCreated: edges.filter((e) => e.edgeType === "same-subject").length,
    crossSubjectEdgesCreated: edges.filter((e) => e.edgeType === "cross-subject").length,
  });

  if (seg.sections.length < 2) {
    const { vector, keywords } = computeTfidf(content, corpus);
    const note = await createNote({
      ownerId: req.user.id,
      subjectId: subject._id,
      title: title.trim(),
      sourceType,
      rawText: content.trim(),
      keywords,
      vector,
      ocrFailed,
      ocrConfidence,
      content: normalizeContent(blocks, { title: title.trim() }),
    });
    const edges = await updateGraphForNote(note, ownerNotes);
    markActivity(req.user.id, "note").catch(() => {});
    res.status(201).json({ note: publicNote(note), children: [], ...countLinks(edges) });
    // concept records after the answer (buildConceptsLater), then AI key terms
    return buildConceptsLater([note], subject).then(() => suggestTermsAfterUpload([note], existingNotes, subject));
  }

  // Parent: keeps the whole text for reading, and document-level keywords for
  // display, but is not itself a node the similarity graph links.
  const parentTfidf = computeTfidf(content, corpus);
  const parent = await createNote({
    ownerId: req.user.id,
    subjectId: subject._id,
    title: title.trim(),
    sourceType,
    rawText: content.trim(),
    keywords: parentTfidf.keywords,
    vector: parentTfidf.vector,
    ocrFailed,
    childCount: seg.sections.length,
    splitMethod: seg.method,
    // the whole document, formatted, for "Read the full document"
    content: normalizeContent(blocks, { title: seg.docTitle || title.trim() }),
  });

  // Children: each subtopic's IDF is computed against the rest of the subject
  // AND its sibling sections, so its keywords are what make it distinct from
  // the other parts of the same document - "tlb, frames, offset" for Paging
  // rather than "memory, process" shared by every section.
  // tokenised once each; every section is then compared against all of them
  const corpusSets = corpus.map(tokenSet);
  const sectionSets = seg.sections.map((s) => tokenSet(s.text));
  const children = [];
  const allEdges = [];
  const linkable = [...ownerNotes];
  for (let i = 0; i < seg.sections.length; i++) {
    const s = seg.sections[i];
    const siblings = sectionSets.filter((_, j) => j !== i);
    const { vector, keywords } = computeTfidf(s.text, [...corpusSets, ...siblings]);
    const child = await createNote({
      ownerId: req.user.id,
      subjectId: subject._id,
      title: s.title,
      sourceType,
      rawText: s.text,
      keywords,
      vector,
      ocrFailed: false,
      parentNoteId: parent._id,
      order: i,
      sectionGroup: s.group || null,
      path: s.path || [],
      content: s.content,
      ocrConfidence,
    });
    // Link against the rest of the subject and the siblings saved before it,
    // so related subtopics inside one document connect to each other too.
    allEdges.push(...(await updateGraphForNote(child, linkable)));
    linkable.push(child);
    children.push(child);
  }
  await setChildCount(parent._id, children.length);

  markActivity(req.user.id, "note").catch(() => {});
  res.status(201).json({
    note: publicNote({ ...parent, childCount: children.length }),
    children: children.map(publicNote),
    ...countLinks(allEdges),
  });
  // concept records after the answer (buildConceptsLater), then AI key terms
  buildConceptsLater(children, subject).then(() => suggestTermsAfterUpload(children, existingNotes, subject));
});

// Concept records for new notes are built AFTER the upload has answered.
// Building them for every subtopic of a long document is the slowest part of
// an upload (about 20 s for 21 subtopics on the free plan's ~0.1 CPU), and
// doing it inside the request pushed large uploads past the browser's wait.
// Nothing depends on them being ready at once: a test build rebuilds the
// records of the notes it uses (testEngine.generateQuestions), and
// GET /notes/:id/concepts builds missing ones (routes/noteItems.js).
// Builds run one at a time, so two uploads in quick succession never compete
// for the CPU and memory of a small server; each reads the subject afresh,
// so it sees every note saved before it started.
let conceptQueue = Promise.resolve();
function buildConceptsLater(targets, subject) {
  const ids = new Set(targets.map((t) => String(t._id)));
  const run = conceptQueue
    .catch(() => {})
    .then(async () => {
      const fresh = (await findNotesBySubject(subject._id)).filter((n) => !isSplitParent(n));
      await storeConcepts(fresh.filter((n) => ids.has(String(n._id))), fresh, subject);
    })
    .catch((err) => console.warn("[concepts] background build failed:", err?.message || err));
  conceptQueue = run;
  return run;
}

// After the response: ask the AI for the new notes' key terms (one request for
// all of an upload's subtopics; services/aiKeyTerms.js), then rebuild their
// concept records with them. Nothing happens without an AI key, and a failure
// only means the rules work alone.
function suggestTermsAfterUpload(targets, existingNotes, subject) {
  suggestInBackground(targets, async () => {
    const fresh = (await findNotesBySubject(subject._id)).filter((n) => !isSplitParent(n));
    const ids = new Set(targets.map((t) => String(t._id)));
    await storeConcepts(fresh.filter((n) => ids.has(String(n._id))), fresh, subject);
  });
}

// The machine-readable side of new notes - their concept records, which test
// generation selects from - built as they are saved. A failure here never
// fails the upload: a test build rebuilds missing records.
async function storeConcepts(targets, subjectNotes, subject = null) {
  try {
    const built = await buildConceptsForNotes(withSyllabus(targets, subject), withSyllabus(subjectNotes, subject));
    for (const t of targets) if (built.get(String(t._id))) await updateNote(t._id, { concepts: built.get(String(t._id)) });
  } catch (err) {
    console.warn("[concepts] could not build records for a new note:", err?.message || err);
  }
}

router.get("/:id/notes", async (req, res) => {
  const subject = await findOwnedSubject(req.params.id, req.user.id);
  if (!subject) return res.status(404).json({ error: "subject not found" });

  const notes = await findNotesBySubject(subject._id);
  res.json({ notes: withKeyTerms(notes, notes, { subject }).map(publicNote) });
});

export default router;

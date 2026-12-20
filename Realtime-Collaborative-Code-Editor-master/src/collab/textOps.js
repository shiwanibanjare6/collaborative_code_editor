/*
 * Text-change helpers shared by the server and the browser.
 *
 * A "change" describes one edit to a document:
 *   { from, to, text }  ->  replace characters [from, to) with `text`
 *
 *   insert "x" at 5     -> { from: 5, to: 5, text: "x" }
 *   delete chars 5..8   -> { from: 5, to: 8, text: "" }
 *   replace 5..8 by "y" -> { from: 5, to: 8, text: "y" }
 *
 * An "edit" sent over the network is a LIST of changes, sorted by position,
 * that all refer to the same version of the document. (A user can type in two
 * places before the server answers; keeping those as two small changes,
 * instead of one big block, is what lets other users' edits in between
 * survive the merge.)
 *
 * Written as CommonJS so server.js can require() it and React can import it.
 */
const fastDiff = require('fast-diff');

const MAX_CHANGES_PER_EDIT = 1000;

// List of small changes that turns oldText into newText (Myers diff)
function diff(oldText, newText) {
    const changes = [];
    let pos = 0; // position in oldText
    let current = null; // change being built from adjacent delete/insert parts

    for (const [op, str] of fastDiff(oldText, newText)) {
        if (op === fastDiff.EQUAL) {
            if (current) changes.push(current);
            current = null;
            pos += str.length;
        } else {
            if (!current) current = { from: pos, to: pos, text: '' };
            if (op === fastDiff.DELETE) {
                current.to += str.length;
                pos += str.length;
            } else {
                current.text += str;
            }
        }
    }
    if (current) changes.push(current);
    return changes;
}

function applyChange(text, change) {
    return text.slice(0, change.from) + change.text + text.slice(change.to);
}

// changes are sorted and refer to the same document -> apply right to left
// so earlier positions stay valid
function applyChanges(text, changes) {
    let result = text;
    for (let i = changes.length - 1; i >= 0; i--) result = applyChange(result, changes[i]);
    return result;
}

// server-side check of an edit sent by a client
function isValidChanges(changes, text) {
    if (!Array.isArray(changes) || changes.length > MAX_CHANGES_PER_EDIT) return false;
    let prevTo = 0;
    for (const c of changes) {
        const ok =
            c != null &&
            Number.isInteger(c.from) &&
            Number.isInteger(c.to) &&
            typeof c.text === 'string' &&
            c.from >= prevTo &&
            c.from <= c.to &&
            c.to <= text.length;
        if (!ok) return false;
        prevTo = c.to;
    }
    return true;
}

/*
 * Conflict resolution for ONE of my changes against ONE of theirs.
 * Both were made on the same document; the server accepted theirs first.
 * Returns my change (possibly split in two) so it applies on top of theirs.
 *
 * Rules:
 *   - edits in different places: both are kept, my positions are shifted
 *   - both typed at the same spot: the edit the server accepted first stays
 *     first, mine goes right after it
 *   - overlapping edits: text both of us deleted is deleted once, and my
 *     edit never deletes text the other user just typed (my delete is split
 *     into the part before their text and the part after it)
 */
function rebaseChange(mine, theirs) {
    const shift = theirs.text.length - (theirs.to - theirs.from);
    const theirEnd = theirs.from + theirs.text.length; // end of their new text

    // completely before their edit
    if (mine.to < theirs.from || (mine.to === theirs.from && mine.from < theirs.from)) {
        return [mine];
    }
    // completely after their edit
    if (mine.from > theirs.to || (mine.from === theirs.to && theirs.to > theirs.from)) {
        return [{ from: mine.from + shift, to: mine.to + shift, text: mine.text }];
    }

    // overlapping
    const pieces = [];
    let textPlaced = false;
    if (mine.from < theirs.from) {
        // part of my delete that lies before their edit
        pieces.push({ from: mine.from, to: theirs.from, text: mine.text });
        textPlaced = true;
    }
    if (mine.to > theirs.to) {
        // part of my delete that lies after their edit
        pieces.push({ from: theirEnd, to: mine.to + shift, text: textPlaced ? '' : mine.text });
        textPlaced = true;
    }
    if (!textPlaced) {
        // my edit was inside theirs (or at the same spot): my text goes right after theirs
        pieces.push({ from: theirEnd, to: theirEnd, text: mine.text });
    }
    return pieces;
}

/*
 * Rebase a whole list of my changes over a whole list of theirs
 * (both lists sorted, both relative to the same document).
 * Their changes are applied one by one from left to right, and every one of
 * my changes is shifted/split against each of them in turn.
 */
function rebaseChanges(mine, theirs) {
    let result = mine;
    let offset = 0; // how much their earlier changes moved the later ones
    for (const t of theirs) {
        const theirsNow = { from: t.from + offset, to: t.to + offset, text: t.text };
        result = result.flatMap((m) => rebaseChange(m, theirsNow));
        offset += t.text.length - (t.to - t.from);
    }
    return result;
}

module.exports = {
    diff,
    applyChange,
    applyChanges,
    isValidChanges,
    rebaseChange,
    rebaseChanges,
};

import { isKeiyakuError } from "../src/errors.js";
import assert from "node:assert/strict";
import test from "node:test";
import { parseDebtCreationDocument, parseDebtDocument, serializeDebtDocument, debtStateSchema } from "../src/debt/document.js";
import {
  deriveLocalStem,
  canonicalDebtId,
  physicalDebtSegment,
  DEBT_LOCAL_ID_BYTES,
} from "../src/debt/identity.js";

test("debt identity normalizes titles and fits new stems by whole words", () => {
  assert.equal(deriveLocalStem("  Ship Native Debt!  "), "ship-native-debt");
  assert.equal(deriveLocalStem("Ship review.v2 notes"), "ship-review.v2-notes");
  assert.equal(deriveLocalStem("one two three four five six seven eight nine ten"), "one-two-three-four-five-six");
  assert.equal(
    deriveLocalStem("abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz"),
    "abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz",
  );
  assert.equal(canonicalDebtId("debt/ship-native-debt"), "debt/ship-native-debt");
  assert.equal(canonicalDebtId("debt/ship-review.v2-notes"), "debt/ship-review.v2-notes");
  assert.throws(() => canonicalDebtId("debt/foo..bar"), /noncanonical segment/u);
  assert.throws(() => canonicalDebtId("debt/foo/bar"), /debt ID must be debt\/<id>/u);
});

test("debt physical local-ID budget fits authority and lock components", () => {
  assert.equal(DEBT_LOCAL_ID_BYTES, 240);
  assert.equal(physicalDebtSegment("a".repeat(DEBT_LOCAL_ID_BYTES)), "a".repeat(DEBT_LOCAL_ID_BYTES));
  assert.throws(
    () => physicalDebtSegment("a".repeat(DEBT_LOCAL_ID_BYTES + 1)),
    /debt identity cannot fit the physical filename budget/u,
  );
});

test("Debt persistence reads ignore unknown keys while known fields and creation stay validated", () => {
  const coordinate = "debt/authored";
  const created = parseDebtCreationDocument("---\ntitle: Authored\n---\n");
  assert.equal(created.state, "open");
  assert.equal(created.note, "");
  const document = {
    ...created,
    id: canonicalDebtId(coordinate),
    createdAt: "2026-08-07T01:02:03.004Z",
    updatedAt: "2026-08-07T02:03:04.005Z",
  };
  const bytes = serializeDebtDocument(document);
  const text = Buffer.from(bytes).toString("utf8");
  const extended = Buffer.from(text.replace("createdAt:", "futureMetadata: { opaque: true }\ncreatedAt:"));
  const parsed = parseDebtDocument(extended, coordinate);
  assert.deepEqual(parsed, document);
  assert.deepEqual(serializeDebtDocument(parsed), bytes);
  assert.throws(
    () => parseDebtDocument(Buffer.from(extended.toString().replace("title: Authored\n", "")), coordinate),
    /missing title/u,
  );
  assert.throws(
    () => parseDebtDocument(Buffer.from(extended.toString().replace("priority: 2", "priority: invalid")), coordinate),
    /debt priority/u,
  );
  for (const closed of ["state: done", "note: closed on creation"])
    assert.throws(
      () => parseDebtCreationDocument(`---\ntitle: New\n${closed}\n---\n`),
      /unknown debt front matter key/u,
    );
});

test("Debt authority follows its path and creation stays closed", () => {
  const coordinate = "debt/expected";
  const bytes = Buffer.from(
    "---\nid: debt/other\ntitle: Wrong\nstate: open\npriority: 2\nneeds: []\nnote: ''\ncreatedAt: 2026-08-07T01:02:03.004Z\nupdatedAt: 2026-08-07T01:02:03.004Z\n---\n",
  );
  assert.throws(() => parseDebtDocument(bytes, coordinate), (error: unknown) => isKeiyakuError(error, "debt-authority-corruption"));
  assert.throws(
    () => parseDebtCreationDocument("---\ntitle: Bad\nid: debt/bad\n---\n"),
    /unknown debt front matter key/u,
  );
});

test("Debt states are a closed ledger vocabulary and corrupt state names remain visible", () => {
  assert.deepEqual(debtStateSchema.options, ["open", "done", "drop"]);
  const coordinate = "debt/state";
  const document = {
    ...parseDebtCreationDocument("---\ntitle: State\n---\n"),
    id: canonicalDebtId(coordinate),
    createdAt: "2026-08-07T01:02:03.004Z",
    updatedAt: "2026-08-07T01:02:03.004Z",
  };
  const invalid = Buffer.from(serializeDebtDocument(document))
    .toString("utf8")
    .replace("state: open", "state: unknown");
  assert.throws(
    () => parseDebtDocument(Buffer.from(invalid), coordinate),
    (error: unknown) => {
      assert.ok(isKeiyakuError(error, "debt-authority-corruption"));
      assert.equal(error.coordinate, document.id);
      assert.match(error.message, /debt state is invalid: unknown/u);
      return true;
    },
  );
});

test("stored debt timestamps are canonical and modification never precedes creation", () => {
  const coordinate = "debt/timestamped";
  const document = {
    ...parseDebtCreationDocument("---\ntitle: Timestamped\n---\n"),
    id: canonicalDebtId(coordinate),
    createdAt: "2026-08-07T01:02:03.004Z",
    updatedAt: "2026-08-07T01:02:03.004Z",
  };
  const noncanonical = Buffer.from(serializeDebtDocument(document))
    .toString("utf8")
    .replace("2026-08-07T01:02:03.004Z", "2026-08-07T01:02:03Z");
  assert.throws(() => parseDebtDocument(Buffer.from(noncanonical), coordinate), /canonical UTC ISO timestamp/u);
  assert.throws(
    () => parseDebtDocument(serializeDebtDocument({ ...document, updatedAt: "2026-08-07T01:02:03.003Z" }), coordinate),
    /must not precede/u,
  );
});

test("Debt creation Markdown accepts a plain H1 heading without YAML front matter", () => {
  const created = parseDebtCreationDocument("# Plain Debt Title\n\nFirst line.\nSecond line.\n");
  assert.deepEqual(created, {
    title: "Plain Debt Title",
    state: "open",
    priority: 2,
    needs: [],
    note: "",
    body: "First line.\nSecond line.\n",
  });
  assert.deepEqual(parseDebtCreationDocument("---\r\ntitle: Windows\r\npriority: 1\r\n---\r\nline 1\r\n"), {
    title: "Windows",
    state: "open",
    priority: 1,
    needs: [],
    note: "",
    body: "line 1\r\n",
  });
  assert.deepEqual(parseDebtCreationDocument("---\ntitle: Header Only\n---"), {
    title: "Header Only",
    state: "open",
    priority: 2,
    needs: [],
    note: "",
    body: "",
  });
  assert.throws(() => parseDebtCreationDocument("no heading here"), /YAML front matter or an H1/u);
});

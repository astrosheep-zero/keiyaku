import { isKeiyakuError } from "../src/errors.js";
import assert from "node:assert/strict";
import test from "node:test";
import {
  parseDebtCreationDocument,
  parseDebtDocument,
  serializeDebtDocument,
  debtStateSchema,
  type DebtDocument,
} from "../src/debt/document.js";
import {
  deriveLocalStem,
  canonicalDebtId,
  canonicalDebtNeedId,
  physicalDebtSegment,
  DEBT_LOCAL_ID_BYTES,
} from "../src/debt/identity.js";

const coordinate = "debt/stored";

function storedDocument(overrides: Partial<DebtDocument> = {}): DebtDocument {
  return {
    ...parseDebtCreationDocument("---\ntitle: Stored\n---\n"),
    id: canonicalDebtId(coordinate),
    createdAt: "2026-08-07T01:02:03.004Z",
    updatedAt: "2026-08-07T01:02:03.004Z",
    ...overrides,
  };
}

function serializedText(document: DebtDocument): string {
  return Buffer.from(serializeDebtDocument(document)).toString("utf8");
}

test("debt identity normalizes titles, canonicalizes coordinates, and budgets local-ID bytes", () => {
  for (const [title, stem] of [
    ["  Ship Native Debt!  ", "ship-native-debt"],
    ["Ship review.v2 notes", "ship-review.v2-notes"],
    ["one two three four five six seven eight nine ten", "one-two-three-four-five-six"],
    ["abcdefghijklmnopqrstuvwxyz".repeat(2), "abcdefghijklmnopqrstuvwxyz".repeat(2)],
  ] as const)
    assert.equal(deriveLocalStem(title), stem);
  assert.equal(canonicalDebtId("debt/ship-native-debt"), "debt/ship-native-debt");
  assert.equal(canonicalDebtId("debt/ship-review.v2-notes"), "debt/ship-review.v2-notes");
  assert.throws(() => canonicalDebtId("debt/foo..bar"), /noncanonical segment/u);
  assert.throws(() => canonicalDebtId("debt/foo/bar"), /debt ID must be debt\/<id>/u);
  assert.equal(DEBT_LOCAL_ID_BYTES, 240);
  assert.equal(physicalDebtSegment("a".repeat(DEBT_LOCAL_ID_BYTES)), "a".repeat(DEBT_LOCAL_ID_BYTES));
  assert.throws(
    () => physicalDebtSegment("a".repeat(DEBT_LOCAL_ID_BYTES + 1)),
    /debt identity cannot fit the physical filename budget/u,
  );
});

test("stored Debt authority preserves unknown keys while validating known content and path identity", () => {
  const document = storedDocument();
  const bytes = serializeDebtDocument(document);
  const extended = Buffer.from(serializedText(document).replace("createdAt:", "futureMetadata: { opaque: true }\ncreatedAt:"));
  const parsed = parseDebtDocument(extended, coordinate);
  assert.deepEqual(parsed, document);
  assert.deepEqual(serializeDebtDocument(parsed), bytes);
  assert.throws(
    () => parseDebtDocument(Buffer.from(extended.toString().replace("title: Stored\n", "")), coordinate),
    /missing title/u,
  );
  assert.throws(
    () => parseDebtDocument(Buffer.from(extended.toString().replace("priority: 2", "priority: invalid")), coordinate),
    /debt priority/u,
  );
  assert.throws(
    () => parseDebtDocument(extended, "debt/other"),
    (error: unknown) => isKeiyakuError(error, "debt-authority-corruption"),
  );
  for (const closed of ["state: done", "note: closed on creation", "id: debt/bad"])
    assert.throws(
      () => parseDebtCreationDocument(`---\ntitle: New\n${closed}\n---\n`),
      /unknown debt front matter key/u,
    );
});

test("creation and stored Markdown preserve mixed prerequisite order and refuse invalid IDs", () => {
  const markdown = (needs: string) => `---\ntitle: Mixed needs\nneeds: [${needs}]\n---\n`;
  const expected = ["kei/predecessor", "debt/older", "kei/other"].map(canonicalDebtNeedId);
  const creation = parseDebtCreationDocument(markdown(expected.join(", ")));
  assert.deepEqual(creation.needs, expected);
  const stored = storedDocument(creation);
  assert.deepEqual(parseDebtDocument(serializeDebtDocument(stored), coordinate).needs, expected);
  assert.throws(() => parseDebtCreationDocument(markdown("kei/other, debt/older, kei/other")), /duplicates/u);
  assert.throws(() => parseDebtCreationDocument(markdown("kei/other/nonflat")), /canonical/u);
  assert.throws(() => canonicalDebtId("kei/other"), /debt ID must be/u);
});

test("Debt states are a closed ledger vocabulary and corrupt state names remain visible", () => {
  assert.deepEqual(debtStateSchema.options, ["open", "done", "drop"]);
  const document = storedDocument();
  const invalid = serializedText(document).replace("state: open", "state: unknown");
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
  const document = storedDocument();
  const noncanonical = serializedText(document).replace("2026-08-07T01:02:03.004Z", "2026-08-07T01:02:03Z");
  assert.throws(() => parseDebtDocument(Buffer.from(noncanonical), coordinate), /canonical UTC ISO timestamp/u);
  assert.throws(
    () => parseDebtDocument(serializeDebtDocument({ ...document, updatedAt: "2026-08-07T01:02:03.003Z" }), coordinate),
    /must not precede/u,
  );
});

test("Debt creation Markdown accepts a plain H1 heading without YAML front matter", () => {
  assert.deepEqual(parseDebtCreationDocument("# Plain Debt Title\n\nFirst line.\nSecond line.\n"), {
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

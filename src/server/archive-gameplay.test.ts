import assert from "node:assert/strict";
import test from "node:test";

import {
  createArchiveAcquisition,
  getArchiveCategories,
  getArchiveAcquisitionUpdate,
  getArchivePropertyOptions,
  getArchivePropertyProgress,
  getArchiveRecordArtStyles,
  getArchiveRecordModifiers,
  getVintageArchiveUpdate,
} from "./archive-gameplay.ts";

const standard = {
  original_style: true,
  mint: false,
  foil: false,
  unlocked: false,
  seasonal: false,
  lottery: 0,
  vintage: false,
};

test("archive categories preserve the original modifier order", () => {
  assert.deepEqual(
    getArchiveCategories({
      ...standard,
      foil: true,
      seasonal: true,
    }),
    ["standard", "foil", "seasonal"],
  );
  assert.deepEqual(
    getArchiveCategories({ ...standard, mint: true }),
    ["standard", "mint"],
  );
});

test("Original variants do not add archive categories or completion statistics", () => {
  const original = {
    _id: "original",
    ...standard,
    original: true,
    foil: true,
    card_renderer: "museum",
    values: { actual: 120 },
  };
  const entry = createArchiveAcquisition(original);
  const modifiers = getArchiveRecordModifiers({ modifiers: entry.modifiers });
  assert.deepEqual(entry.modifiers, ["standard", "foil"]);
  assert.deepEqual(modifiers, ["standard", "foil"]);
  assert.deepEqual(
    getArchivePropertyProgress(
      { modifiers, artStyles: [] },
      { activeArtStyles: ["museum"], seasonalEligible: true },
    ),
    { archived: 2, total: 7 },
  );
});

test("archive records expose discovered property sets without per-item history", () => {
  const archive = {
    modifiers: ["standard", "foil", "seasonal"] as const,
    art_styles: ["legacy", "abstract"],
  };

  assert.deepEqual(getArchiveRecordModifiers({ modifiers: [...archive.modifiers] }), [
    "standard",
    "foil",
    "seasonal",
  ]);
  assert.deepEqual(getArchiveRecordArtStyles(archive), [
    "legacy",
    "abstract",
  ]);
});

test("acquisition cannot replace an existing frozen snapshot when legacy provenance is absent", () => {
  const generated = { _id: "item", ...standard, foil: true, card_renderer: "arcade" };
  const archive_acquisition = createArchiveAcquisition(generated);
  const update = getArchiveAcquisitionUpdate({
    ...generated, archive_acquisition, foil: false, vintage: true,
    card_renderer: "zine", original_style: false, archive_registration_pending: false,
  });
  assert.deepEqual(update.archive_acquisition, archive_acquisition);
  assert.equal(update.archive_registration_pending, false, "acquiring unchanged artwork must not queue already settled archive credit");
});

test("acquisition and Vintage updates retain only frozen properties, even when passed an older snapshot", () => {
  const generated = { ...standard, foil: true, card_renderer: "arcade" };
  const properties = { modifiers: ["standard", "foil"] as const, art_style: "arcade" };
  assert.deepEqual(createArchiveAcquisition(generated), { ...properties, modifiers: [...properties.modifiers] });
  const item = {
    ...generated, foil: false, card_renderer: "zine", original_style: false,
    archive_acquisition: {
      ...properties, modifiers: [...properties.modifiers],
      source_item_id: "old-item", archived_at: "2026-09-02T00:00:00.000Z",
    },
  };
  assert.deepEqual(getArchiveAcquisitionUpdate(item).archive_acquisition, {
    modifiers: ["standard", "foil"], art_style: "arcade",
  });
  assert.deepEqual(getVintageArchiveUpdate(item).archive_acquisition, {
    modifiers: ["standard", "foil", "vintage"], art_style: "arcade",
  });
});

test("archive property progress includes possible and historical variants", () => {
  assert.deepEqual(
    getArchivePropertyProgress(
      {
        modifiers: ["standard", "foil"],
        artStyles: ["legacy", "retired-style"],
      },
      {
        activeArtStyles: ["museum", "legacy", "zine"],
        seasonalEligible: false,
      },
    ),
    { archived: 4, total: 9 },
  );
  assert.deepEqual(
    getArchivePropertyProgress(
      {
        modifiers: ["standard", "seasonal"],
        artStyles: [],
      },
      {
        activeArtStyles: [],
        seasonalEligible: false,
      },
    ),
    { archived: 2, total: 7 },
  );
});

test("archive property options expose incomplete variants", () => {
  assert.deepEqual(
    getArchivePropertyOptions(
      {
        modifiers: ["standard"],
        artStyles: ["retired-style"],
      },
      {
        activeArtStyles: ["museum", "legacy"],
        seasonalEligible: true,
      },
    ),
    {
      modifiers: [
        "standard",
        "mint",
        "foil",
        "unlocked",
        "seasonal",
        "vintage",
        "lottery",
      ],
      artStyles: ["legacy", "retired-style"],
    },
  );
});

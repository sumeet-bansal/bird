import { afterEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type FeatureOverrides,
  addFeatureOverrides,
  applyFeatureOverrides,
  clearFeatureOverridesCache,
  getFeatureOverridesSnapshot,
  refreshFeatureOverridesCache,
} from "../src/lib/runtime-features.js";
import {
  buildLikesFeatures,
  buildListsFeatures,
  buildSearchFeatures,
} from "../src/lib/twitter-client-features.js";

/** The overrides with no cache file and no env input: the bundled defaults alone. */
function defaultOverrides(): FeatureOverrides {
  delete process.env["BIRD_FEATURES_JSON"];
  process.env["BIRD_FEATURES_PATH"] = path.join(
    os.tmpdir(),
    `bird-test-${randomUUID()}`,
    "none.json",
  );
  clearFeatureOverridesCache();
  const { overrides } = getFeatureOverridesSnapshot();
  clearFeatureOverridesCache();
  return overrides;
}

describe("runtime-features", () => {
  afterEach(() => {
    delete process.env["BIRD_FEATURES_JSON"];
    delete process.env["BIRD_FEATURES_CACHE"];
    delete process.env["BIRD_FEATURES_PATH"];
    clearFeatureOverridesCache();
  });

  it("applies global and set overrides from env json", () => {
    process.env["BIRD_FEATURES_JSON"] = JSON.stringify({
      global: {
        global_flag: true,
        ignored: "nope",
      },
      sets: {
        search: {
          global_flag: false,
          search_only: true,
          bad: 1,
        },
        likes: {
          likes_only: true,
        },
        lists: {
          responsive_web_text_conversations_enabled: true,
        },
      },
    });

    clearFeatureOverridesCache();
    const search = buildSearchFeatures();
    expect(search["global_flag"]).toBe(false);
    expect(search["search_only"]).toBe(true);
    expect(search["bad"]).toBeUndefined();

    const likes = buildLikesFeatures();
    expect(likes["global_flag"]).toBe(true);
    expect(likes["likes_only"]).toBe(true);

    const lists = buildListsFeatures();
    expect(lists["responsive_web_text_conversations_enabled"]).toBe(true);
  });

  it("refresh merges defaults with existing cache", async () => {
    const cacheDir = path.join(os.tmpdir(), `bird-test-${randomUUID()}`);
    await mkdir(cacheDir, { recursive: true });
    const cachePath = path.join(cacheDir, "features.json");

    await writeFile(
      cachePath,
      JSON.stringify(
        {
          global: {
            existing_flag: true,
          },
          sets: {
            search: {
              existing_search: false,
            },
          },
        },
        null,
        2,
      ),
    );

    process.env["BIRD_FEATURES_PATH"] = cachePath;
    await refreshFeatureOverridesCache();

    const raw = await readFile(cachePath, "utf8");
    const parsed = JSON.parse(raw) as {
      global?: Record<string, boolean>;
      sets?: Record<string, Record<string, boolean>>;
    };

    expect(parsed.global?.["existing_flag"]).toBe(true);
    expect(parsed.global?.["responsive_web_grok_annotations_enabled"]).toBe(false);
    expect(parsed.sets?.["search"]?.["existing_search"]).toBe(false);
  });

  it("applies overrides from cache file", async () => {
    const cacheDir = path.join(os.tmpdir(), `bird-test-${randomUUID()}`);
    await mkdir(cacheDir, { recursive: true });
    const cachePath = path.join(cacheDir, "features.json");

    await writeFile(
      cachePath,
      JSON.stringify(
        {
          global: {
            file_flag: true,
          },
          sets: {
            search: {
              file_search: true,
            },
          },
        },
        null,
        2,
      ),
    );

    process.env["BIRD_FEATURES_PATH"] = cachePath;
    clearFeatureOverridesCache();

    const search = buildSearchFeatures();
    expect(search["file_flag"]).toBe(true);
    expect(search["file_search"]).toBe(true);
  });

  it("includes required lists API feature flags", () => {
    const features = buildListsFeatures();
    expect(features["responsive_web_graphql_exclude_directive_enabled"]).toBe(true);
    expect(features["blue_business_profile_image_shape_enabled"]).toBe(true);
    expect(features["responsive_web_text_conversations_enabled"]).toBe(false);
    expect(features["tweetypie_unmention_optimization_enabled"]).toBe(true);
    expect(features["vibe_api_enabled"]).toBe(true);
    expect(features["interactive_text_enabled"]).toBe(true);
  });

  it("addFeatureOverrides persists merges and invalidates cache", async () => {
    const cacheDir = path.join(os.tmpdir(), `bird-test-${randomUUID()}`);
    await mkdir(cacheDir, { recursive: true });
    const cachePath = path.join(cacheDir, "features.json");
    process.env["BIRD_FEATURES_PATH"] = cachePath;
    clearFeatureOverridesCache();

    await addFeatureOverrides("likes", { healed_flag: true });

    const raw = JSON.parse(await readFile(cachePath, "utf8")) as {
      sets?: Record<string, Record<string, boolean>>;
    };
    expect(raw.sets?.["likes"]?.["healed_flag"]).toBe(true);

    // Warm cache, then add another flag — applyFeatureOverrides must see both.
    expect(applyFeatureOverrides("likes", { base: false })["healed_flag"]).toBe(true);
    await addFeatureOverrides("likes", { second_flag: false });
    const merged = applyFeatureOverrides("likes", { base: true });
    expect(merged["healed_flag"]).toBe(true);
    expect(merged["second_flag"]).toBe(false);
    expect(merged["base"]).toBe(true);

    const snapshot = getFeatureOverridesSnapshot();
    expect(snapshot.cachePath).toBe(cachePath);
    expect(snapshot.overrides.sets?.["likes"]?.["second_flag"]).toBe(false);
  });

  it("preserves corrupt cache as .bak before rewriting", async () => {
    const cacheDir = path.join(os.tmpdir(), `bird-test-${randomUUID()}`);
    await mkdir(cacheDir, { recursive: true });
    const cachePath = path.join(cacheDir, "features.json");
    const corrupt = "{not valid json!!!";
    await writeFile(cachePath, corrupt, "utf8");
    process.env["BIRD_FEATURES_PATH"] = cachePath;
    clearFeatureOverridesCache();

    await addFeatureOverrides("likes", { healed_flag: true });

    const bak = await readFile(`${cachePath}.bak`, "utf8");
    expect(bak).toBe(corrupt);

    const parsed = JSON.parse(await readFile(cachePath, "utf8")) as {
      sets?: Record<string, Record<string, boolean>>;
    };
    expect(parsed.sets?.["likes"]?.["healed_flag"]).toBe(true);
  });

  it("keeps the well-formed parts of a malformed cache file", async () => {
    const cacheDir = path.join(os.tmpdir(), `bird-test-${randomUUID()}`);
    await mkdir(cacheDir, { recursive: true });
    const cachePath = path.join(cacheDir, "features.json");
    await writeFile(
      cachePath,
      JSON.stringify({
        global: [true],
        sets: {
          search: { kept_flag: true, dropped_flag: "yes" },
          likes: { only_bad: 1 },
          lists: "not a set",
        },
      }),
      "utf8",
    );
    const expectedLists = defaultOverrides().sets?.["lists"];
    process.env["BIRD_FEATURES_PATH"] = cachePath;
    clearFeatureOverridesCache();

    const search = buildSearchFeatures();
    expect(search["kept_flag"]).toBe(true);
    expect(search["dropped_flag"]).toBeUndefined();

    const { overrides } = getFeatureOverridesSnapshot();
    expect(overrides.sets?.["search"]).toEqual({ kept_flag: true });
    expect(overrides.sets?.["likes"]).toBeUndefined();
    expect(overrides.sets?.["lists"]).toEqual(expectedLists);
  });

  it("ignores a cache file that is not JSON", async () => {
    for (const contents of ["{not valid json!!!", "", '{"global": {"a": true}', "global: {}"]) {
      const cacheDir = path.join(os.tmpdir(), `bird-test-${randomUUID()}`);
      await mkdir(cacheDir, { recursive: true });
      const cachePath = path.join(cacheDir, "features.json");
      await writeFile(cachePath, contents, "utf8");
      const expected = defaultOverrides();
      process.env["BIRD_FEATURES_PATH"] = cachePath;
      clearFeatureOverridesCache();

      expect(getFeatureOverridesSnapshot().overrides).toEqual(expected);
    }
  });

  it("reads a cache file that is JSON but not an object as empty, without a .bak", async () => {
    for (const contents of ["[1, 2]", "5", "null", '"text"']) {
      const cacheDir = path.join(os.tmpdir(), `bird-test-${randomUUID()}`);
      await mkdir(cacheDir, { recursive: true });
      const cachePath = path.join(cacheDir, "features.json");
      await writeFile(cachePath, contents, "utf8");
      const expected = defaultOverrides();
      process.env["BIRD_FEATURES_PATH"] = cachePath;
      clearFeatureOverridesCache();

      expect(getFeatureOverridesSnapshot().overrides).toEqual(expected);
      await addFeatureOverrides("likes", { healed_flag: true });
      expect(existsSync(`${cachePath}.bak`)).toBe(false);
    }
  });

  it("ignores BIRD_FEATURES_JSON that is not JSON", () => {
    for (const value of ["{oops", '{"global": {"a": true}', "global=true"]) {
      const expected = defaultOverrides();
      process.env["BIRD_FEATURES_JSON"] = value;
      clearFeatureOverridesCache();

      expect(getFeatureOverridesSnapshot().overrides).toEqual(expected);
    }
  });
});

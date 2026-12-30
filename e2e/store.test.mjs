// Settings → Store end to end against a stub store Worker: the catalog drives
// the button, a licence request installs the module by itself once approved,
// a paid module shows its price and the payment methods, and installs with the code
// its payer is shown after paying.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { start } from "./harness.mjs";
import { signEnvelope } from "../api/vendor/seal/envelope.ts";
import { sha256hex, signManifest } from "../api/vendor/seal/package.ts";

const KEY = generateKeyPairSync("ed25519");
const PEM = KEY.publicKey.export({ type: "spki", format: "pem" }).toString();
const CODE = readFileSync(join(new URL("./fixtures/modules/", import.meta.url).pathname, "hello", "index.js"));
const TOKEN = "t".repeat(43);
// 1×1 PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==", "base64");
const license = () =>
  signEnvelope(Buffer.from(JSON.stringify({ id: "R-1", email_hash: "h", product: "inkledger.hello", issued: 1, v: 1 })), "inkledger-license-v1\n", KEY.privateKey);

function bundle() {
  const manifest = {
    id: "hello",
    version: "1.0.0",
    product: "inkledger.hello",
    entry: "index.js",
    hostApi: { min: 1, max: 1 },
    slots: ["sidebar-footer"],
    name: { en: "Hello", it: "Ciao" },
    files: { "index.js": sha256hex(CODE) },
  };
  const signature = signManifest(manifest, "inkledger-package-v1\n", KEY.privateKey);
  return JSON.stringify({ format: "seal-bundle-v1", manifest, signature, files: { "index.js": CODE.toString("base64") } });
}

const item = over => ({
  id: "hello",
  product: "inkledger.hello",
  version: "1.0.0",
  hostApi: { min: 1, max: 1 },
  name: { en: "Hello", it: "Ciao" },
  tagline: { en: "Says hello in the sidebar.", it: "Saluta nella barra laterale." },
  mode: "request",
  price: { amount: 2.99, currency: "EUR" },
  methods: { card: true, bitcoin: "soon" },
  ...over,
});

/** A stub of the store Worker; `state` is what it answers. */
async function stubWorker(state) {
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const send = (data, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(typeof data === "string" ? data : JSON.stringify(data));
    };
    state.calls.push({ path: req.url, body: body ? JSON.parse(body) : undefined });
    if (req.url === "/catalog") return send({ v: 1, items: state.items });
    if (req.url === "/request") return send({ token: TOKEN });
    if (req.url === `/request/${TOKEN}`) return send(state.approved ? { status: "approved", license: state.license } : { status: "pending" });
    if (req.url === "/checkout") return send({ token: "c".repeat(43), url: `http://127.0.0.1:${server.address().port}/buy` });
    if (req.url === "/buy") return send("checkout");
    if (req.url === `/claim/${"c".repeat(43)}`) return send({ status: "paid" });
    if (req.url === "/claim-paid") return /abcd/i.test(body) ? send({ license: license(), product: "inkledger.hello" }) : send({ error: "code" }, 404);
    if (req.url?.startsWith("/download/inkledger.hello?token=")) return send(bundle());
    if (req.url === "/bundle/inkledger.hello") return send(bundle());
    // A licence's timestamp proof, and the explorer it is checked against (docs/work/ideas/onchain-licences.md).
    if (req.url === "/ots/R-1" && state.proof) return send(state.proof);
    if (state.block && !state.explorerDown) {
      if (req.url === `/api/block-height/${state.block.height}`) return send(state.block.hash);
      if (req.url === `/api/block/${state.block.hash}`) return send({ merkle_root: state.block.merkleRoot, timestamp: state.block.time });
    }
    if (req.url?.startsWith("/img/")) {
      res.writeHead(200, { "content-type": "image/png" });
      return res.end(PNG);
    }
    send({ error: "nope" }, 404);
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  // Pictures point at the stub itself.
  const self = `http://127.0.0.1:${server.address().port}`;
  state.items = state.items.map(i => JSON.parse(JSON.stringify(i).replaceAll("STUB", self)));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

async function withStore(state, body, seed) {
  state.calls = [];
  const worker = await stubWorker(state);
  const app = await start({ seed, env: { STORE_URL: worker.url, OTS_EXPLORER: `${worker.url}/api`, MODULES_TRUST_EXTRA_KEY: PEM, MODULES_TRUST_EXTRA_KEY_IN_PRODUCTION: "1" } });
  try {
    await app.page.goto(app.base + "/settings/store");
    await app.page.locator('[data-store-item="hello"]').waitFor();
    await body({ ...app, state });
    assert.deepEqual(app.errors, [], "no page errors");
  } finally {
    await app.stop();
    worker.close();
  }
}

test("a free-release module: request a licence, it installs by itself once approved", () =>
  withStore(
    {
      items: [item()],
      license: signEnvelope(
        Buffer.from(JSON.stringify({ id: "R-1", email_hash: "h", product: "inkledger.hello", issued: 1, v: 1 })),
        "inkledger-license-v1\n",
        KEY.privateKey,
      ),
    },
    async ({ page, state }) => {
      const row = page.locator('[data-store-item="hello"]');
      // During the preview: the future price crossed out, and free.
      await row.getByText("Free during the preview").waitFor();
      assert.equal(await row.locator("s").textContent(), "€2.99");
      await row.getByRole("button", { name: "Request licence" }).click();
      const sheet = page.getByRole("dialog");
      await sheet.getByLabel("Email").fill("fan@example.com");
      await sheet.getByLabel("Message (optional)").fill("Lovely");
      await sheet.getByRole("button", { name: "Send request" }).click();
      await sheet.getByText("Request sent.").waitFor();
      assert.deepEqual(state.calls.find(c => c.path === "/request")?.body, {
        product: "inkledger.hello",
        email: "fan@example.com",
        message: "Lovely",
        locale: "en",
      });
      await page.keyboard.press("Escape");
      await row.getByRole("button", { name: "Awaiting approval" }).waitFor();

      state.approved = true;
      // The page polls every 10 s; the module lands and loads in the sidebar.
      await row.getByText("Active").waitFor({ timeout: 25_000 });
      await page.getByText("Hello installed and active").waitFor();
      await page.reload();
      await page.getByTestId("module-hello").waitFor();
    },
  ));

test("a paid module shows its price, Bitcoin coming soon; the code shown after payment installs it", () =>
  withStore({ items: [item({ mode: "paid" })] }, async ({ page, context, state }) => {
    const row = page.locator('[data-store-item="hello"]');
    await row.getByRole("button", { name: "€2.99" }).click();
    const sheet = page.getByRole("dialog");
    await sheet.locator('[data-method="bitcoin"]').getByText("Coming soon").waitFor();
    assert.equal(await sheet.locator('[data-method="bitcoin"] input').isDisabled(), true);
    const popup = context.waitForEvent("page");
    await sheet.getByRole("button", { name: "Pay €2.99" }).click();
    await (await popup).waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/buy$/);
    assert.deepEqual(state.calls.find(c => c.path === "/checkout")?.body, { product: "inkledger.hello", method: "card" });
    await sheet.getByText("Finish the payment in the browser").waitFor();

    // The checkout's token is never asked for the licence: only the payer's code gets it.
    const code = sheet.getByLabel("Code shown after payment");
    await code.fill("WRONG");
    await sheet.getByRole("button", { name: "Install" }).click();
    await sheet.getByRole("alert").getByText("That code isn’t right", { exact: false }).waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-invalid") === "true");
    await code.fill("abcd-efgh-jkmn-pqrs");
    await sheet.getByRole("button", { name: "Install" }).click();
    await page.getByText("Hello installed and active").waitFor();
    await row.getByText("Active").waitFor();
    assert.deepEqual(state.calls.filter(c => c.path === "/claim-paid").map(c => c.body), [{ code: "WRONG" }, { code: "abcd-efgh-jkmn-pqrs" }]);
    assert.ok(!state.calls.some(c => c.path?.startsWith("/claim/")));
  }));

test("a module removed by hand reinstalls from the store with its licence", () =>
  withStore(
    { items: [item()] },
    async ({ page, state }) => {
      const row = page.locator('[data-store-item="hello"]');
      await row.getByRole("button", { name: "Install" }).click();
      await row.getByText("Active").waitFor();
      assert.ok(state.calls.some(c => c.path === "/bundle/inkledger.hello" && typeof c.body?.license === "string"));
      await page.reload();
      await page.getByTestId("module-hello").waitFor();
    },
    db => db.q("INSERT INTO server_settings (key, value, updated_at) VALUES ('modules.licenses', ?, ?)", JSON.stringify([license()]), Date.now()),
  ));

test("the product sheet shows the gallery and leads to the request in place", () =>
  withStore(
    {
      items: [
        item({
          hero: "STUB/img/hero.png",
          gallery: [
            { src: "STUB/img/1.png", caption: { en: "First picture", it: "Prima" } },
            { src: "STUB/img/2.png", caption: { en: "Second picture", it: "Seconda" } },
          ],
          description: { en: ["It says hello."], it: ["Saluta."] },
          highlights: [{ icon: "heart", title: { en: "Friendly", it: "Gentile" }, body: { en: "Very.", it: "Molto." } }],
        }),
      ],
    },
    async ({ page }) => {
      await page.getByRole("button", { name: "Details of Hello" }).click();
      const sheet = page.getByRole("dialog");
      await sheet.getByText("It says hello.").waitFor();
      await sheet.getByText("Friendly").waitFor();
      await sheet.getByText("1 / 3").waitFor();
      await sheet.getByRole("button", { name: "Next picture" }).click();
      await sheet.getByText("First picture").waitFor();
      await sheet.getByRole("button", { name: "Show picture 3" }).click();
      await sheet.getByText("Second picture").waitFor();
      assert.equal(await sheet.locator("img").first().evaluate(i => i.naturalWidth), 1, "pictures load through the server");

      // Autoplay: the progress bar runs, and stops while the pointer rests on it.
      const progress = sheet.locator("[data-gallery-progress]");
      await progress.waitFor({ state: "attached" });
      await sheet.getByRole("region", { name: "Pictures" }).hover();
      assert.equal(await progress.evaluate(el => el.style.animationPlayState), "paused");

      // Full screen: arrows and keys, Esc back to the sheet.
      await sheet.getByRole("button", { name: "Show full screen" }).first().click();
      const box = page.getByRole("dialog").last();
      await box.getByText("3 / 3").waitFor();
      await page.keyboard.press("ArrowRight");
      await box.getByText("1 / 3").waitFor();
      await page.keyboard.press("Escape");
      await sheet.getByText("It says hello.").waitFor();
      // Focus is back on the picture that opened full screen.
      await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Show full screen", null, { timeout: 2000 });

      await sheet.getByRole("button", { name: "Request licence" }).click();
      await sheet.getByLabel("Email").waitFor();
      await sheet.getByText("By continuing you accept the").waitFor();
      await sheet.getByRole("button", { name: "Back" }).click();
      await sheet.getByText("It says hello.").waitFor();
    },
  ));

test("with reduced motion the gallery stays still", () =>
  withStore(
    { items: [item({ hero: "STUB/img/hero.png", gallery: [{ src: "STUB/img/1.png", caption: { en: "One", it: "Uno" } }] })] },
    async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.reload();
      await page.getByRole("button", { name: "Details of Hello" }).click();
      await page.getByRole("dialog").getByText("1 / 2").waitFor();
      assert.equal(await page.locator("[data-gallery-progress]").count(), 0);
    },
  ));

test("a licence downloads as a file, is removed, and comes back from that file", () =>
  withStore(
    { items: [item()] },
    async ({ page, dir }) => {
      const card = page.locator('[data-store-item="hello"]');
      await card.getByRole("button", { name: "Install" }).click();
      await card.getByRole("button", { name: "Active: manage Hello" }).click();
      await page.getByText("Valid for good on this server.", { exact: false }).waitFor();
      const download = page.waitForEvent("download");
      await page.getByRole("menuitem", { name: "Download licence" }).click();
      const file = join(dir, "hello.ikllicense");
      await (await download).saveAs(file);
      assert.equal(JSON.parse(readFileSync(file, "utf8")).format, "inkledger-license-v1");

      await card.getByRole("button", { name: "Active: manage Hello" }).click();
      await page.getByRole("menuitem", { name: "Remove licence" }).click();
      await page.getByRole("alertdialog").getByRole("button", { name: "Remove licence" }).click();
      await card.getByRole("button", { name: "Needs a licence: manage Hello" }).waitFor();

      await page.getByLabel("Restore licence…").setInputFiles(file);
      await page.getByText("Licence for Hello restored").waitFor();
      await card.getByRole("button", { name: "Active: manage Hello" }).waitFor();
    },
    db => db.q("INSERT INTO server_settings (key, value, updated_at) VALUES ('modules.licenses', ?, ?)", JSON.stringify([license()]), Date.now()),
  ));

test("the compact layout shows small tiles, survives a reload, and a tile opens its sheet", () =>
  withStore(
    {
      items: [
        item({ hero: "STUB/img/hero.png", badge: "new" }),
        ...["one", "two", "three", "four"].map((id, i) =>
          item({ id, product: `inkledger.${id}`, name: { en: `Mod ${i + 1}`, it: `Mod ${i + 1}` }, mode: i % 2 ? "paid" : "request" }),
        ),
      ],
    },
    async ({ page }) => {
      const list = page.locator("[data-store-layout]");
      assert.equal(await list.getAttribute("data-store-layout"), "large");
      await page.getByRole("radio", { name: "Compact" }).click();
      assert.equal(await list.getAttribute("data-store-layout"), "compact");
      // Four tiles to a row on a wide window, so a tile is well under half the list's width.
      const listBox = await list.boundingBox();
      const tileBox = await page.locator('[data-store-item="hello"]').boundingBox();
      assert.ok(tileBox && listBox && tileBox.width < listBox.width / 3, `tile ${tileBox?.width} of ${listBox?.width}`);
      if (process.env.E2E_SHOTS) await page.locator("#store-modules").screenshot({ path: join(process.env.E2E_SHOTS, "store-compact.png") });

      await page.reload();
      await page.locator('[data-store-item="hello"]').waitFor();
      assert.equal(await list.getAttribute("data-store-layout"), "compact");
      const tile = page.locator('[data-store-item="hello"]');
      await tile.getByRole("button", { name: "Request licence" }).waitFor();
      await page.locator('[data-store-item="two"]').getByRole("button", { name: "€2.99" }).waitFor();
      await tile.getByRole("button", { name: "Details of Hello" }).click();
      await page.getByRole("dialog").getByText("Says hello in the sidebar.").first().waitFor();
    },
  ));

test("a licence shows its Bitcoin proof", async () => {
  const { serializeProof, toHex } = await import("../contracts/ots.ts");
  const { createHash } = await import("node:crypto");
  const text = license();
  const digest = new Uint8Array(createHash("sha256").update(text, "utf8").digest());
  // The licence's digest → sha256 → in block 800000: that hash is the block's merkle root.
  const root = new Uint8Array(createHash("sha256").update(digest).digest());
  const proofOf = (d, att) => Buffer.from(serializeProof({ digest: d, timestamp: { attestations: [], ops: [{ op: { name: "sha256" }, next: { attestations: [att], ops: [] } }] } })).toString("base64");
  const complete = proofOf(digest, { kind: "bitcoin", height: 800000 });
  const block = { height: 800000, hash: "0".repeat(60) + "abcd", merkleRoot: toHex(root.slice().reverse()), time: 1_700_000_000 };
  const state = { items: [item()], proof: { status: "pending", block: null, ots: proofOf(digest, { kind: "pending", uri: "https://a.pool.opentimestamps.org" }), backfilled: false }, block };
  await withStore(
    state,
    async ({ page }) => {
      const shows = async text => {
        await page.reload();
        await page.getByRole("button", { name: "Details of Hello" }).click();
        await page.getByRole("dialog").getByTestId("licence-proof").getByText(text).waitFor();
        await page.keyboard.press("Escape");
      };
      await shows("Being anchored on Bitcoin");
      state.proof = { status: "complete", block: 800000, ots: complete, backfilled: false };
      await shows(/^On Bitcoin since .+ · block 800000$/);
      state.proof = { ...state.proof, backfilled: true };
      await shows(/^Existed by .+ \(proof added later\)$/);
      state.explorerDown = true;
      await shows("Proof saved; checking needs the network");
      state.explorerDown = false;
      state.proof = { status: "complete", block: 800000, ots: proofOf(new Uint8Array(32).fill(9), { kind: "bitcoin", height: 800000 }), backfilled: false };
      await shows("The proof doesn't match this licence");
    },
    async db => {
      await db.q("INSERT INTO server_settings (key, value, updated_at) VALUES ('modules.licenses', ?, 1) ON CONFLICT (key) DO UPDATE SET value = excluded.value", JSON.stringify([text]));
    },
  );
});


test("assigning to a team: people with no address are said so, one company address fills them all, then each buys", () =>
  withStore(
    { items: [item({ mode: "paid" })] },
    async ({ page, state }) => {
      await page.getByRole("button", { name: "Details of Hello" }).click();
      const sheet = page.getByRole("dialog");
      await sheet.getByRole("button", { name: "Assign…" }).click();
      const dialog = page.getByRole("dialog", { name: "Who gets Hello" });
      await dialog.getByRole("radio", { name: "A team" }).click();
      await dialog.getByRole("combobox", { name: "Team" }).click();
      await page.getByRole("option", { name: "Shop floor" }).click();
      // No addresses on their profiles: the names are labels, the fields empty, and the dialog says what is missing.
      await dialog.getByText("Federico Esempio", { exact: true }).waitFor();
      const federico = dialog.getByRole("textbox", { name: "Address for Federico Esempio" });
      assert.equal(await federico.inputValue(), "");
      assert.equal(await federico.getAttribute("aria-invalid"), "true");
      await dialog.locator("[data-dist-missing]").getByText(/^2 people have no email address yet/).waitFor();
      const buy = dialog.getByRole("button", { name: "Buy 2 licences" });
      assert.equal(await buy.isDisabled(), true);
      // The company's mailbox for everyone, typed once; a row can still be changed by hand.
      await dialog.getByRole("textbox", { name: /^Same address for everyone/ }).fill("licences@company.example");
      await dialog.getByRole("button", { name: "Use for all" }).click();
      assert.equal(await federico.inputValue(), "licences@company.example");
      assert.equal(await dialog.getByRole("textbox", { name: "Address for Gianluca Verdi" }).inputValue(), "licences@company.example");
      await dialog.locator("[data-dist-missing]").waitFor({ state: "detached" });
      await buy.click();
      await dialog.getByText("Pay each one", { exact: false }).waitFor();
      assert.deepEqual(
        state.calls.filter(c => c.path === "/checkout").map(c => c.body),
        [
          { product: "inkledger.hello", method: "card", email: "licences@company.example" },
          { product: "inkledger.hello", method: "card", email: "licences@company.example" },
        ],
      );
    },
    async db => {
      const ids = [];
      for (const name of ["Federico Esempio", "Gianluca Verdi"]) {
        const [{ id }] = await db.q("INSERT INTO users (username, role, display_name, created_at) VALUES (?, 'member', ?, 1) RETURNING id", name.split(" ")[0].toLowerCase(), name);
        ids.push(id);
      }
      const [{ id: team }] = await db.q("INSERT INTO teams (name, created_at) VALUES ('Shop floor', 1) RETURNING id");
      for (const id of ids) await db.q("INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, 'member')", team, id);
    },
  ));

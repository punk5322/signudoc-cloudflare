import { expect, test } from "@playwright/test";
import pg from "pg";

import { e2eDatabaseUrl, e2eSetupToken } from "../playwright.config";
import { writeSamplePdf } from "./support/sample-pdf";

const PASSWORD = "correct horse battery staple 42";

test("a sender picks the medical preset for AI placement and types a label with suggestions", async ({
  page,
}, testInfo) => {
  const runId = String(Date.now());
  const pdfPath = await writeSamplePdf(testInfo.outputPath("release.pdf"));
  const requests: unknown[] = [];

  await page.goto("/setup");
  await page.getByLabel("Organization name").fill("Preset Test Org");
  await page.getByLabel("Your name").fill("Ada Admin");
  await page.getByLabel("Your email").fill(`admin+${runId}@example.com`);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByLabel("Support email").fill(`help+${runId}@example.com`);
  await page.getByLabel("Setup token").fill(e2eSetupToken);
  await page.getByRole("button", { name: "Finish setup" }).click();
  await expect(page).toHaveURL(/\/settings#organization$/);

  await page.goto("/envelopes/new");
  await page.getByLabel("Envelope title").fill("Records release");
  await page.getByLabel("Upload PDF").setInputFiles(pdfPath);
  await page.getByRole("button", { name: "Next ->" }).click();
  await page.getByLabel("Signer 1 name").fill("Pat Patient");
  await page.getByLabel("Signer 1 email").fill(`pat+${runId}@example.com`);
  await page.getByRole("button", { name: "Next →" }).click();
  await expect(page).toHaveURL(/\/prepare$/);

  const database = new pg.Client({ connectionString: e2eDatabaseUrl });

  await database.connect();

  const signerId = (
    await database.query<{ id: string }>(
      "select id from public.signers where email = $1",
      [`pat+${runId}@example.com`],
    )
  ).rows[0]?.id;

  await database.end();
  expect(signerId).toBeTruthy();

  // The route is answered here: the preset the editor sends is what is
  // checked, and no model is called.
  await page.route("**/api/envelopes/*/ai-fields", async (route) => {
    requests.push(route.request().postDataJSON());
    await route.fulfill({
      body: JSON.stringify({
        fields: [
          {
            height: 0.04,
            label: "Date of birth",
            page: 1,
            required: false,
            signerId,
            type: "text",
            width: 0.25,
            x: 0.1,
            y: 0.3,
          },
        ],
      }),
      contentType: "application/json",
      status: 200,
    });
  });

  // A pick made before the page has hydrated is lost to React's own state.
  await page.waitForLoadState("networkidle");
  await page
    .getByLabel("Kind of document")
    .first()
    .selectOption({ label: "Medical form" });
  await page.screenshot({ path: testInfo.outputPath("menu.png") });
  await page
    .getByRole("button", { name: "Place fields with AI" })
    .first()
    .click();
  await expect(page.getByText(/Added 1 suggested field/).first()).toBeVisible();
  expect(requests).toEqual([{ preset: "medical" }]);

  // A text field placed by hand gets a label box with type-ahead.
  await page.getByRole("button", { exact: true, name: "Text" }).click();
  const target = page.getByLabel("Place Text on page 1");
  const box = await target.boundingBox();

  await target.click({
    position: { x: box!.width * 0.5, y: box!.height * 0.7 },
  });

  const label = page
    .getByLabel("What the signer enters")
    .locator("visible=true");

  const listId = (await label.getAttribute("list")) ?? "";

  await label.fill("Pat");
  await expect(page.locator(`[id="${listId}"] option`).first()).toHaveAttribute(
    "value",
    "Patient name",
  );
  await page.screenshot({ path: testInfo.outputPath("label.png") });
  await label.fill("Referring chiropractor");
  await expect(page.getByRole("status")).toHaveText("Saved");

  // The typed label, not a suggestion, is what was saved.
  const check = new pg.Client({ connectionString: e2eDatabaseUrl });

  await check.connect();

  const labels = (
    await check.query<{ label: string | null }>(
      "select label from public.fields where signer_id = $1 order by label",
      [signerId],
    )
  ).rows.map((row) => row.label);

  await check.end();
  expect(labels).toEqual(["Date of birth", "Referring chiropractor"]);
});

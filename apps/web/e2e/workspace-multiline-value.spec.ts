import { expect, type Page, test } from "@playwright/test";

// A one-line input drops line breaks, so a key pasted into it, or already in
// the Environment and then edited, used to be published as one line.
const KEY = "-----BEGIN KEY-----\nabc\ndef\n-----END KEY-----\n";

const copy = async (page: Page, text: string) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate((value) => navigator.clipboard.writeText(value), text);
};

test("a pasted key keeps its lines, and editing it keeps the rest", async ({
  page,
}) => {
  await page.goto("/workspace?preview=protected");
  await expect(page.getByRole("heading", { name: "Variables" })).toBeVisible();
  await page.getByRole("button", { name: "Add variable" }).click();
  const dialog = page.getByRole("dialog", { name: "Add variable" });
  await dialog.getByLabel("Name", { exact: true }).fill("TLS_KEY");
  await dialog.getByText("Only me", { exact: true }).last().click();

  await copy(page, KEY);
  const value = dialog.getByRole("textbox", { name: "Value", exact: true });
  await value.focus();
  await page.keyboard.press("ControlOrMeta+V");
  await expect(value).toHaveAttribute("type", "password");
  await expect(dialog).not.toContainText("BEGIN KEY");
  await dialog.getByTestId("add-variable-reveal").click();
  await expect(value).toHaveValue(KEY);
  await dialog.getByRole("button", { name: "Add variable" }).last().click();

  const row = page.getByTestId("environment-variable-TLS_KEY");
  const rowValue = page.getByLabel("TLS_KEY value");
  await expect(rowValue).toHaveAttribute("type", "password");
  // Typing into the masked field must not replace the hidden lines.
  await rowValue.focus();
  await page.keyboard.type("x");
  await row.getByRole("button", { name: "Reveal TLS_KEY" }).click();
  await expect(rowValue).toHaveValue(KEY);

  await rowValue.focus();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type("# note");
  await expect(rowValue).toHaveValue(`${KEY}# note`);
});

test("pasting several lines into a revealed value keeps the caret", async ({
  page,
}) => {
  await page.goto("/workspace?preview=protected");
  await page.getByRole("button", { name: "Add variable" }).click();
  const dialog = page.getByRole("dialog", { name: "Add variable" });
  await dialog.getByTestId("add-variable-reveal").click();
  const value = dialog.getByRole("textbox", { name: "Value", exact: true });
  await value.fill("[]");
  await page.keyboard.press("ArrowLeft");
  await copy(page, "one\ntwo");
  await page.keyboard.press("ControlOrMeta+V");
  await page.keyboard.type("!");
  await expect(value).toHaveValue("[one\ntwo!]");
});

test("a copied line's trailing line break isn't added to the value", async ({
  page,
}) => {
  await page.goto("/workspace?preview=protected");
  await page.getByRole("button", { name: "Add variable" }).click();
  const dialog = page.getByRole("dialog", { name: "Add variable" });
  const value = dialog.getByRole("textbox", { name: "Value", exact: true });
  await copy(page, "sk-local-check-123\n");
  await value.focus();
  await page.keyboard.press("ControlOrMeta+V");
  await dialog.getByTestId("add-variable-reveal").click();
  await expect(value).toHaveValue("sk-local-check-123");
});

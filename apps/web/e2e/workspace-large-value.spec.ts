import { expect, test } from "@playwright/test";

test("pasting a value over the size limit is refused and keeps the draft", async ({
  page,
}) => {
  await page.goto("/workspace?preview=protected");
  const value = page.getByLabel("API_ORIGIN value");
  await value.fill("https://edited.example");
  await value.evaluate((element: HTMLInputElement) => {
    const set = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;
    set?.call(element, "x".repeat(1024 * 1024 + 1));
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await expect(page.getByText("over 1 MiB")).toBeVisible();
  await expect(value).toHaveValue("https://edited.example");
});

import { describe, it, expect } from "vitest";
import { langOf, ownLanguage } from "./build-job.js";

describe("the site's other-language versions are no source of the quoting model", () => {
  it("reads the version from the address", () => {
    expect(langOf("https://dworek.example/nocleg-poznan")).toBe("");
    expect(langOf("https://dworek.example/en/accomodation")).toBe("en");
    expect(langOf("https://dworek.example/ru/%d1%86%d0%b5%d0%bd%d0%bd%d0%b8%d0%ba")).toBe("ru");
    expect(langOf("https://dworek.example/en-gb/prices")).toBe("en");
    expect(langOf("https://de.dworek.example/preise")).toBe("de");
    expect(langOf("https://www.dworek.example/energia")).toBe("");
    expect(langOf("https://dworek.pl/cennik")).toBe("");
  });
  it("keeps the unmarked pages when they are a good part of the site", () => {
    const pages = [{ url: "https://d.example/cennik", text: "x".repeat(900) }, { url: "https://d.example/en/prices", text: "x".repeat(300) }, { url: "https://d.example/de/preise", text: "x".repeat(200) }];
    expect(ownLanguage(pages).map((p) => p.url)).toEqual(["https://d.example/cennik"]);
  });
  it("leaves out nothing when the unmarked pages are a small part", () => {
    const pages = [{ url: "https://d.example/", text: "x".repeat(50) }, { url: "https://d.example/uk/a", text: "x".repeat(900) }, { url: "https://d.example/en/a", text: "x".repeat(800) }];
    expect(ownLanguage(pages)).toBe(pages);
  });
  it("keeps the version with the most text when every page is marked", () => {
    const pages = [{ url: "https://d.example/pl/cennik", text: "x".repeat(900) }, { url: "https://d.example/en/prices", text: "x".repeat(300) }];
    expect(ownLanguage(pages).map((p) => p.url)).toEqual(["https://d.example/pl/cennik"]);
  });
  it("leaves a site of one version as it is", () => {
    const pages = [{ url: "https://d.example/a", text: "x" }, { url: "https://d.example/b", text: "y" }];
    expect(ownLanguage(pages)).toBe(pages);
  });
});

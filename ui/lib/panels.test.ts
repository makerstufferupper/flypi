/**
 * The tree's collapse preference is a localStorage flag like the sheet's, so the test is the
 * round trip plus what a fresh page (nothing stored) picks up. Default is open.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadTreeOpen, saveTreeOpen } from "./panels.ts";

afterEach(() => {
	localStorage.clear();
	vi.restoreAllMocks();
});

describe("tree open preference", () => {
	it("a fresh page has the tree open", () => {
		expect(loadTreeOpen()).toBe(true);
	});

	it("saves and reads back a collapsed tree", () => {
		saveTreeOpen(false);
		expect(loadTreeOpen()).toBe(false);
	});

	it("saves and reads back an open tree", () => {
		saveTreeOpen(true);
		expect(loadTreeOpen()).toBe(true);
	});

	it("garbage in storage falls back to open", () => {
		localStorage.setItem("flypi.treeOpen", "yes-please");
		expect(loadTreeOpen()).toBe(true);
	});

	it("a throwing localStorage (private mode) does not throw", () => {
		vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
			throw new Error("private mode");
		});
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new Error("private mode");
		});
		expect(loadTreeOpen()).toBe(true);
		expect(() => saveTreeOpen(false)).not.toThrow();
	});
});
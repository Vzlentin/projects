/**
 * The repositories of the project: each a name and the real path of the top level of a Git checkout, which the store
 * lists so that an item can name the repository that its work lands in.
 */
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { Repository } from "../protocol/item.ts";
import type { StoreTx } from "./project-store.ts";

/**
 * The real path of `path`, which resolves against `cwd`. The path must be the top level of a Git checkout. It runs
 * outside a transaction of the store.
 */
export async function checkoutPath(path: string, cwd: string): Promise<string> {
	const asked = resolve(cwd, path);

	const real = await realpath(asked).catch(() => {
		throw new Error(`No folder at ${asked}`);
	});

	if ((await gitTopLevel(real)) !== real) throw new Error(`${asked} is not the top level of a Git checkout`);

	return real;
}

/**
 * Adds `repository`, whose path is the real path of a checkout top level (`checkoutPath`), and gives it. Neither the
 * name nor the path can be in the store already.
 */
export async function addRepository(tx: StoreTx, repository: Repository): Promise<Repository> {
	const repositories = await tx.repositories();

	if (repositories.some((found) => found.name === repository.name)) {
		throw new Error(`Repository ${repository.name} is already in the project`);
	}

	const same = repositories.find((found) => found.path === repository.path);

	if (same !== undefined) throw new Error(`Repository ${same.name} already has the path ${repository.path}`);
	await tx.addRepository(repository);

	return repository;
}

/** The top level of the Git checkout that holds the folder `path`, or nothing when no checkout holds it. */
function gitTopLevel(path: string): Promise<string | undefined> {
	return new Promise((done) => {
		execFile("git", ["rev-parse", "--show-toplevel"], { cwd: path, encoding: "utf8" }, (error, stdout) => {
			done(error === null ? stdout.trim() : undefined);
		});
	});
}

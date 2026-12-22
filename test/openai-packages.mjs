// The `openai` packages the tests run against: v5 (runs on every Node the SDK supports) and, on Node 22+
// where v7 can run, the last v7 whose chat streams read `iterator` (7.79) and the current v7. With
// OPENAI_NEWEST (an entry file, set by scripts/test-latest.mjs) they run against that package only.
const major = Number(process.versions.node.split(".")[0]);
const load = async (label, name) => ({ label, OpenAI: (await import(name)).default });
const newest = process.env.OPENAI_NEWEST;
export const packages = newest ? [await load("openai newest", newest)] : [await load("openai 5", "openai-v5")];
if (!newest && major >= 22) packages.push(await load("openai 7.79", "openai-v7-79"), await load("openai 7", "openai"));
/** The newest one available. */
export const OpenAI = packages[packages.length - 1].OpenAI;

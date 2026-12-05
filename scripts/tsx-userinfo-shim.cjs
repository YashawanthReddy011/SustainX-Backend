// tsx uses os.userInfo() only to name its temporary loader directory. Some
// managed Windows Node environments throw ENOMEM there, even though the app
// itself can run. Keep the native implementation everywhere it works.
const os = require("node:os");
const shimOption = `--require="${__filename.replace(/\\/g, "/")}"`;
if (!(process.env.NODE_OPTIONS || "").includes(__filename)) {
	process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, shimOption].filter(Boolean).join(" ");
}

try {
	os.userInfo();
} catch {
	const username = (process.env.USERNAME || process.env.USER || "sustainx").replace(/[^a-zA-Z0-9_.-]/g, "_");
	os.userInfo = () => ({
		username,
		uid: -1,
		gid: -1,
		shell: null,
		homedir: process.env.USERPROFILE || os.tmpdir(),
	});
	require("node:module").syncBuiltinESMExports();
}

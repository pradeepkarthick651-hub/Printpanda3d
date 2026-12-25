const { applicationDefault, initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");

async function main() {
  const uid = process.argv[2] && process.argv[2].trim();
  if (!uid) {
    throw new Error("Usage: node set-admin-claim.cjs <FIREBASE_AUTH_UID>");
  }

  initializeApp({
    credential: applicationDefault(),
    projectId: "printpanda-6768c"
  });
  const auth = getAuth();
  await auth.getUser(uid);
  await auth.setCustomUserClaims(uid, { admin: true });

  console.log(`Assigned the admin: true custom claim to account UID ${uid}.`);
}

main().catch((error) => {
  console.error("Could not assign the admin custom claim:", error.message);
  process.exitCode = 1;
});

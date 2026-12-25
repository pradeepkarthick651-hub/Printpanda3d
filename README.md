# Printpanda3d

3D printing order management website. The current frontend is a static HTML/CSS/JavaScript app backed by Firebase Authentication and Cloud Firestore.

## Authentication and access setup

1. In Firebase Authentication, enable Email/Password for admin sign-in and add the website's production hostname to Authentication's authorized domains (and `localhost` for local development).
2. Publish [`firestore.rules`](./firestore.rules) in Firebase Console under **Firestore Database → Rules**. Admins must have the Firebase Auth custom claim `admin: true`. Admins can list and change orders.
3. Create the admin account in Firebase Authentication, then grant its UID the claim from a trusted environment with Firebase Admin SDK. Never put Admin SDK credentials in this website:

   ```js
   const user = await getAuth().getUser(adminUid);
   await getAuth().setCustomUserClaims(adminUid, {
     ...user.customClaims,
     admin: true
   });
   ```

   After changing claims, the admin must sign out and sign in again.

## Customer order tracking

Customers enter their tracking ID, and the website reads only the matching document in `publicOrderTracking`. These documents contain only the Order ID, date, model, quantity, and current status. Firestore rules allow customers to read a document by ID but not list tracking documents or read the private `order` collection. Customer sign-in and Cloud Functions are not required.

Publish the updated Firestore rules from the Firebase Console, or deploy only the rules from the repository root:

```powershell
firebase deploy --only firestore:rules --project printpanda-6768c
```

New tracking IDs are generated using the browser's cryptographic random number generator. Existing orders are left unchanged and are not automatically added to the public tracking collection.

## One-time admin claim utility

The isolated [`admin-tools`](./admin-tools/) utility uses Firebase Admin SDK and Application Default Credentials to set the admin user's custom claims to exactly `{ admin: true }`. This replaces any previous custom claims for that UID. Do not copy credentials into this repository.

In VS Code PowerShell, from the repository root:

```powershell
cd .\admin-tools
npm install
gcloud auth application-default login
node .\set-admin-claim.cjs YOUR_FIREBASE_AUTH_UID
```

The Google account used for Application Default Credentials must have permission to update Firebase Authentication users in project `printpanda-6768c`. The script is intentionally not run automatically; provide the UID only when you are ready to run it.

The utility targets the same Firebase project as `firebase-config.js`.

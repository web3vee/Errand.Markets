import 'server-only';
import { applicationDefault, cert, getApps, initializeApp, type App } from 'firebase-admin/app';

/**
 * Firebase Admin, for the two things Firebase does for us: verifying Google sign-ins (Firebase Auth ID
 * tokens) and file storage (Cloud Storage for Firebase). The database is not Firebase (Supabase Postgres).
 *
 * Credentials: FIREBASE_SERVICE_ACCOUNT_JSON (the service-account key JSON, raw or base64), or Google
 * Application Default Credentials where the host provides them. Project: FIREBASE_PROJECT_ID, falling
 * back to the web config's NEXT_PUBLIC_FIREBASE_PROJECT_ID.
 */
export function firebaseProjectId(): string | null {
  return process.env.FIREBASE_PROJECT_ID || process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || null;
}

/** Whether server-side Firebase is set up (a project, plus credentials of either kind). */
export function firebaseAdminConfigured(): boolean {
  return Boolean(firebaseProjectId() && (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || process.env.GOOGLE_APPLICATION_CREDENTIALS || process.env.FIREBASE_USE_ADC === '1'));
}

function serviceAccount(raw: string) {
  const text = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
  return JSON.parse(text) as { project_id?: string; client_email?: string; private_key?: string };
}

let app: App | null = null;
export function firebaseAdmin(): App {
  if (app) return app;
  const existing = getApps()[0];
  if (existing) return (app = existing);
  const projectId = firebaseProjectId();
  if (!projectId) throw new Error('FIREBASE_PROJECT_ID (or NEXT_PUBLIC_FIREBASE_PROJECT_ID) is required');
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  const credential = raw ? cert(serviceAccount(raw) as Parameters<typeof cert>[0]) : applicationDefault();
  app = initializeApp({ credential, projectId, storageBucket: process.env.FIREBASE_STORAGE_BUCKET || `${projectId}.firebasestorage.app` });
  return app;
}

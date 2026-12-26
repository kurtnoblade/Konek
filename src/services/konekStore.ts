import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import {
  ACTION_URL_REGEX,
  DEFAULT_PROFILE,
  DEFAULT_SOCIALS,
  LIMITS,
  isValidImageSource,
  normalizeUrl,
  sanitizeId,
} from '../data/defaultSocials';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import type { BrandProfile, SocialLinkItem } from '../types/social';

export const PAGE_ID = 'konek';
export const PAGE_PATH = `pages/${PAGE_ID}`;
export const SOCIALS_PATH = `pages/${PAGE_ID}/socials`;

function sanitizeProfilePayload(profile: BrandProfile) {
  const name = profile.name.trim().slice(0, LIMITS.NAME_MAX) || 'Konek';
  const tagline = profile.tagline.trim().slice(0, LIMITS.TAGLINE_MAX);
  const photoUrl = profile.photoUrl.trim();
  if (!isValidImageSource(photoUrl, LIMITS.PHOTO_URL_MAX)) {
    throw new Error('Profile picture must be an HTTPS image link or uploaded photo under 180 KB.');
  }
  return { name, tagline, photoUrl };
}

function sanitizeSocialPayload(item: SocialLinkItem, fallbackOrder: number) {
  const label = item.label.trim().slice(0, LIMITS.LABEL_MAX);
  if (!label) {
    throw new Error('Display name is required.');
  }
  const handle = item.handle.trim().slice(0, LIMITS.HANDLE_MAX);
  const url = normalizeUrl(item.url).slice(0, LIMITS.URL_MAX);
  if (!ACTION_URL_REGEX.test(url)) {
    throw new Error('Enter a valid URL (https://...), email, or phone link.');
  }

  const qrValue = item.qrValue.trim().slice(0, LIMITS.QR_VALUE_MAX);
  const qrImageUrl = item.qrImageUrl.trim();
  if (qrImageUrl && !isValidImageSource(qrImageUrl, LIMITS.QR_IMAGE_URL_MAX)) {
    throw new Error('QR image must be an HTTPS image URL or uploaded image under 220 KB.');
  }

  const order = Math.max(
    0,
    Math.min(LIMITS.ORDER_MAX, Math.round(Number.isFinite(item.order) ? item.order : fallbackOrder))
  );

  return {
    platform: item.platform,
    label,
    handle,
    url,
    qrMode: item.qrMode,
    qrValue,
    qrImageUrl,
    visible: Boolean(item.visible),
    order,
  };
}

async function ensureSeeded(
  profileToUse: BrandProfile,
  socialsToSeed: SocialLinkItem[],
  isAlreadySeeded: boolean
): Promise<boolean> {
  if (isAlreadySeeded) return false;

  const pageRef = doc(db, 'pages', PAGE_ID);
  const snap = await getDoc(pageRef);
  if (snap.exists()) return false;

  const cleanProfile = sanitizeProfilePayload(profileToUse);
  const batch = writeBatch(db);
  batch.set(pageRef, {
    ...cleanProfile,
    seeded: true,
    updatedAt: serverTimestamp(),
  });

  socialsToSeed.slice(0, 50).forEach((item, index) => {
    const clean = sanitizeSocialPayload(item, index);
    const id = sanitizeId(item.id);
    batch.set(doc(db, 'pages', PAGE_ID, 'socials', id), {
      ...clean,
      updatedAt: serverTimestamp(),
    });
  });

  try {
    await batch.commit();
    return true;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, PAGE_PATH);
  }
}

export async function saveProfileToCloud(
  nextProfile: BrandProfile,
  fallbackSocials: SocialLinkItem[],
  isSeeded: boolean
): Promise<void> {
  const clean = sanitizeProfilePayload(nextProfile);
  if (!isSeeded) {
    const created = await ensureSeeded(clean, fallbackSocials, false);
    if (created) return;
  }

  try {
    await updateDoc(doc(db, 'pages', PAGE_ID), {
      ...clean,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, PAGE_PATH);
  }
}

export async function saveSocialToCloud(
  item: SocialLinkItem,
  currentProfile: BrandProfile,
  currentSocials: SocialLinkItem[],
  isSeeded: boolean
): Promise<void> {
  const clean = sanitizeSocialPayload(item, currentSocials.length);
  const id = sanitizeId(item.id);

  if (!isSeeded) {
    const exists = currentSocials.some((entry) => entry.id === item.id);
    const seededList = exists
      ? currentSocials.map((entry) => (entry.id === item.id ? { ...item, ...clean, id } : entry))
      : [...currentSocials, { ...item, ...clean, id }];
    const created = await ensureSeeded(currentProfile, seededList, false);
    if (created) return;
  }

  const targetRef = doc(db, 'pages', PAGE_ID, 'socials', id);
  try {
    await setDoc(targetRef, {
      ...clean,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `${SOCIALS_PATH}/${id}`);
  }
}

export async function deleteSocialFromCloud(
  id: string,
  currentProfile: BrandProfile,
  currentSocials: SocialLinkItem[],
  isSeeded: boolean
): Promise<void> {
  const cleanId = sanitizeId(id);
  if (!isSeeded) {
    const remaining = currentSocials.filter((entry) => entry.id !== id);
    await ensureSeeded(currentProfile, remaining, false);
    return;
  }

  try {
    await deleteDoc(doc(db, 'pages', PAGE_ID, 'socials', cleanId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `${SOCIALS_PATH}/${cleanId}`);
  }
}

export async function reorderSocialsInCloud(
  orderedItems: SocialLinkItem[],
  currentProfile: BrandProfile,
  isSeeded: boolean
): Promise<void> {
  const reindexed = orderedItems.map((item, index) => ({ ...item, order: index }));
  if (!isSeeded) {
    await ensureSeeded(currentProfile, reindexed, false);
    return;
  }

  const batch = writeBatch(db);
  reindexed.forEach((item, index) => {
    const clean = sanitizeSocialPayload(item, index);
    const id = sanitizeId(item.id);
    batch.update(doc(db, 'pages', PAGE_ID, 'socials', id), {
      order: clean.order,
      updatedAt: serverTimestamp(),
    });
  });

  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, SOCIALS_PATH);
  }
}

export async function resetKonekToDefaults(): Promise<void> {
  const pageRef = doc(db, 'pages', PAGE_ID);
  const existingSnap = await getDocs(
    query(collection(db, 'pages', PAGE_ID, 'socials'), limit(50))
  );

  const batch = writeBatch(db);
  existingSnap.forEach((docSnap) => {
    batch.delete(docSnap.ref);
  });

  batch.set(pageRef, {
    ...DEFAULT_PROFILE,
    seeded: true,
    updatedAt: serverTimestamp(),
  });

  DEFAULT_SOCIALS.forEach((item, index) => {
    const clean = sanitizeSocialPayload(item, index);
    batch.set(doc(db, 'pages', PAGE_ID, 'socials', sanitizeId(item.id)), {
      ...clean,
      updatedAt: serverTimestamp(),
    });
  });

  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, PAGE_PATH);
  }
}

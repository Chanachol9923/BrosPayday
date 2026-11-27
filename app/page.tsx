'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Item, Party, Payee, Store } from '@/lib/types';
import { CURRENCIES, currencyOf } from '@/lib/types';
import { computeSplit, repaymentKey, repaymentView } from '@/lib/split';
import { formatMoney, rescaleAmount, uid } from '@/lib/format';
import { hueForIndex } from '@/lib/colors';
import { useKeyboardInset } from '@/lib/keyboard';
import {
  addPhotoMeta,
  addPreset,
  addProfile,
  applyPreset,
  archiveCurrent,
  deleteFromHistory,
  deletePreset,
  deleteProfile,
  hasPaymentDetails,
  isWorthKeeping,
  linkPhotoToExpense,
  loadStore,
  newParty,
  partyLabel,
  payeeFor as lookupPayee,
  photosForExpense,
  placeholderStore,
  presetFromParty,
  referencedPhotoIds,
  relativeDate,
  renamePreset,
  removePhotoMeta,
  renameProfile,
  reopenFromHistory,
  eventsToMove,
  saveStore,
  saveToHistory,
  setCurrent,
  setPayee,
  startSession,
  switchProfile,
  updateCurrent,
} from '@/lib/store';
import type { SharedParty } from '@/lib/share';
import { buildShareUrl, eventCodeUrl, readShareHash, withCodes } from '@/lib/share';
import type { EventCode } from '@/lib/share';
import {
  QR_ENCODE,
  deletePhoto,
  deletePhotos,
  getPhotoBlob,
  savePhoto,
  setCloudPhotoFetcher,
  sweepOrphans,
} from '@/lib/photos';
import { cloudConfigured } from '@/lib/supabase/client';
import { useCloud } from '@/lib/cloud/useCloud';
import {
  groupPath,
  downloadPhoto,
  receiptPath,
  removePhoto as removePhoto_cloud,
  uploadPhoto,
} from '@/lib/cloud/photos';
import { CloudGate, CloudLoading, GoogleMark } from '@/components/CloudGate';
import { AccountSheet } from '@/components/AccountSheet';
import { OpenCodeSheet } from '@/components/OpenCodeSheet';
import { AccessSheet } from '@/components/AccessSheet';
import { diffParty } from '@/lib/cloud/diff';
import type { EventPerson, ShareLink } from '@/lib/cloud/api';
import {
  applyOps,
  eventShareCode,
  listEventAccess,
  listShareLinks,
  readSharedParty,
  revokeEventShare,
  shareCapability,
  writeSharedParty,
} from '@/lib/cloud/api';
import { PartyHeader } from '@/components/PartyHeader';
import { PeoplePanel } from '@/components/PeoplePanel';
import { ExpenseList } from '@/components/ExpenseList';
import { ExpenseSheet } from '@/components/ExpenseSheet';
import { Results } from '@/components/Results';
import { TripView } from '@/components/TripView';
import { setFuel, type KnownPlace } from '@/lib/trip';
import { Proof } from '@/components/Proof';
import { ProfileSheet } from '@/components/ProfileSheet';
import { HistorySheet } from '@/components/HistorySheet';
import { PresetSheet } from '@/components/PresetSheet';
import { ShareSheet } from '@/components/ShareSheet';
import { ImportSheet } from '@/components/ImportSheet';
import { PhotoShelf } from '@/components/PhotoShelf';
import { PhotoViewer } from '@/components/PhotoViewer';
import { MemberSheet } from '@/components/MemberSheet';
import { PayQrSheet } from '@/components/PayQrSheet';
import { Avatar } from '@/components/Avatar';
import {
  Bookmark,
  MapIcon,
  Receipt,
  Chevron,
  Clock,
  Copy,
  Dots,
  Inbox,
  Party as PartyIcon,
  Plus,
  Share,
  Trash,
  X,
} from '@/components/Icons';

/** `fuel` marks an expense drafted from the road trip, so saving it links the two. */
type SheetState = { draft: Item; isNew: boolean; fuel?: boolean } | null;
type Modal = null | 'profiles' | 'history' | 'presets' | 'share' | 'opencode' | 'access';

const MODE_KEY = 'brospayday.mode';
/**
 * Every device event already moved into an account, by id. Once moved it never
 * moves again — not even into a different account, so a friend signing in on
 * this laptop does not get a copy of your events.
 */
const MOVED_KEY = 'brospayday.moved.v1';

export default function Page() {
  const [store, setStore] = useState<Store>(placeholderStore);
  const [loaded, setLoaded] = useState(false);
  const [view, setView] = useState<'setup' | 'results' | 'trip'>('setup');
  const [sheet, setSheet] = useState<SheetState>(null);
  const [modal, setModal] = useState<Modal>(null);
  const [incoming, setIncoming] = useState<SharedParty | null>(null);
  const [shareUrl, setShareUrl] = useState('');
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [memberId, setMemberId] = useState<string | null>(null);
  const [payFor, setPayFor] = useState<{ fromId: string; toId: string; amount: number } | null>(null);
  const [photoIndex, setPhotoIndex] = useState<number | null>(null);
  const [photoBusy, setPhotoBusy] = useState(0);
  const [localOnly, setLocalOnly] = useState(false);
  /**
   * The device's choice of "on this device only", read on the very first render
   * — the boot effect that sets `localOnly` runs a render later, which is long
   * enough for a signed-in session to start pulling the account's events into a
   * device that asked to keep its own. Only ever passed to the cloud, never
   * rendered, so the first render still matches the server's.
   */
  const [holdForLocal, setHoldForLocal] = useState(
    () => typeof window !== 'undefined' && localStorage.getItem(MODE_KEY) === 'local',
  );
  /** Set when the page was opened with a share token rather than by a Group member. */
  const [shareMode, setShareMode] = useState<
    /**
     * `role` is what the link itself allows; `signInToEdit` is true when it allows
     * editing but nobody is signed in yet. An edit link changes what other people
     * owe, so it stays view-only until there is a name to put against the change.
     */
    { token: string; role: 'view' | 'edit'; signInToEdit: boolean } | null
  >(null);
  const [shareLoading, setShareLoading] = useState(false);
  const [cloudLinks, setCloudLinks] = useState<ShareLink[]>([]);
  const [inviteUrl, setInviteUrl] = useState<string | null>(null);
  const [viewUrl, setViewUrl] = useState<string | null>(null);
  /** How to pay people back, when the event arrived through a link. */
  const [sharedPayees, setSharedPayees] = useState<Payee[]>([]);
  const [access, setAccess] = useState<EventPerson[]>([]);
  const [signInFailed, setSignInFailed] = useState(false);
  const [badCode, setBadCode] = useState(false);
  /**
   * True from the very first render when the address carries a share code —
   * before anything has been fetched. The cloud has to be held off from that
   * moment, not from whenever the fetch lands, or the two race for the store.
   */
  const [sharePending, setSharePending] = useState(() =>
    typeof window === 'undefined' ? false : new URLSearchParams(window.location.search).has('s'),
  );
  const sharedBase = useRef<Party | null>(null);
  const didLoad = useRef(false);

  useKeyboardInset();

  // A shared event lives in the same store the cloud syncs. Left running, the
  // cloud would pull the viewer's own events over the top of what the link came
  // to show — and push the shared event up into their workspace as if it were
  // theirs. Neither belongs to them.
  // On this device only means exactly that: being signed in as well must not
  // pull the account's events in, write them over the device's own, or push the
  // device's events up. Switching to the account (leaveLocalMode) lifts this.
  const cloud = useCloud(store, setStore, sharePending || !!shareMode || localOnly || holdForLocal);
  /** Cloud is in charge of the data — the local store is not persisted in this mode. */
  const usingCloud = cloud.configured && !localOnly && !shareMode;
  /** A view link may look at everything and change nothing — and so may an
   * edit link in the hands of someone who has not signed in. */
  const readOnly = !!shareMode && (shareMode.role !== 'edit' || shareMode.signInToEdit);

  /* ── boot ────────────────────────────────────────────────────── */
  useEffect(() => {
    // A ref guard, not just the empty dep array: React's dev-mode double-invoke
    // would otherwise run the archive-and-start-fresh step twice.
    if (didLoad.current) return;
    didLoad.current = true;

    const shared = readShareHash(window.location.hash);
    if (shared) {
      history.replaceState(null, '', window.location.pathname + window.location.search);
      setIncoming(shared);
    }

    // Sign-in can only fail on the way back, and the usual cause is the redirect
    // allow-list. Saying so beats a blank screen and a shrug.
    const search = new URLSearchParams(window.location.search);
    if (search.get('signin') === 'failed') {
      history.replaceState(null, '', window.location.pathname);
      setSignInFailed(true);
    }

    // Read before anything else: a code that turns out to be wrong has to put the
    // app back the way this person had it, and that is not knowable afterwards.
    const chosenLocal = localStorage.getItem(MODE_KEY) === 'local';
    if (chosenLocal) setLocalOnly(true);

    /** Start the app the way this device normally starts. */
    const startNormally = () => {
      if (cloudConfigured && !chosenLocal) {
        // useCloud pulls the Group's data; touching the local store here would
        // briefly show someone else's device state and then fight the sync.
        setLoaded(true);
        return;
      }

      // Nothing is seeded — a first visit and a later visit both begin on an
      // empty sheet, and whatever was open last time goes to history.
      const { store: saved } = loadStore();
      const { store: next, archived } = startSession(saved, saved.activeProfileId);
      setStore(next);
      if (archived) setToast(`“${partyLabel(archived)}” saved to history`);
      setLoaded(true);
    };

    const token = search.get('s');
    if (token && cloudConfigured) {
      setShareLoading(true);
      void readSharedParty(token)
        .then((found) => {
          if (!found) {
            // A wrong code must not cost somebody their app. Drop the token from
            // the address bar, start the way this device always starts, and say
            // what happened — on the gate for anyone who lands there, and as a
            // toast for everyone else.
            history.replaceState(null, '', window.location.pathname);
            setSharePending(false);
            setBadCode(true);
            setToast('That code does not open anything — check it and try again');
            startNormally();
            return;
          }
          setShareMode({ token, role: found.role, signInToEdit: found.role === 'edit' });
          setSharedPayees(found.payees);
          sharedBase.current = found.party;
          setStore((prev) => ({
            ...prev,
            current: { ...prev.current, [prev.activeProfileId]: found.party },
          }));
          setLoaded(true);
        })
        .catch(() => {
          history.replaceState(null, '', window.location.pathname);
          setSharePending(false);
          setToast('Could not open that link — check your connection and try again');
          startNormally();
        })
        .finally(() => setShareLoading(false));
      return;
    }

    startNormally();
  }, []);

  useEffect(() => {
    if (loaded && !usingCloud && !shareMode) saveStore(store);
  }, [store, loaded, usingCloud, shareMode]);


  // Photos taken on someone else's phone are fetched on demand and then cached.
  useEffect(() => {
    if (!usingCloud || !party) {
      setCloudPhotoFetcher(null);
      return;
    }
    setCloudPhotoFetcher(async (photoId) => {
      const inParty = (party.photos ?? []).some((p) => p.id === photoId);
      const path = inParty
        ? receiptPath(party.id, photoId)
        : cloud.activeGroupId
          ? groupPath(cloud.activeGroupId, photoId)
          : null;
      return path ? downloadPhoto(path) : null;
    });
    return () => setCloudPhotoFetcher(null);
  });

  /**
   * Whatever was made on this device comes along into the account — every time
   * the account is opened, not just the first, because events made on the device
   * while signed out (or while the server was down) belong in the account too.
   *
   * Automatic, no question asked: switching to the account is the question. Each
   * event goes up once per workspace (remembered by id) and never if the account
   * already has one with that id, so nothing is duplicated however often this
   * runs — and it only ever moves into the first account that opens, never into a
   * second person's who later signs in on the same device. Receipt photos go up
   * with their events. The device keeps its copy, so a
   * failed upload costs nothing and is simply tried again next time.
   *
   * Everything lands in History, except the event that was open on the device:
   * if the account had nothing open, that one stays open, so switching does not
   * take away what you were in the middle of.
   */
  const moving = useRef(false);
  const reopenAfterMove = useRef<string | null>(null);

  useEffect(() => {
    if (!usingCloud || cloud.status !== 'ready' || !cloud.activeGroupId || !cloud.user) return;
    if (moving.current) return;

    const gid = cloud.activeGroupId;
    const userId = cloud.user.id;

    let moved: string[] = [];
    try {
      moved = JSON.parse(localStorage.getItem(MOVED_KEY) ?? '[]');
    } catch {
      moved = [];
    }

    const local = loadStore().store;
    const inAccount = new Set(
      [store.current[gid], ...(store.history[gid] ?? [])].filter(Boolean).map((p) => (p as Party).id),
    );
    const openOnDevice = new Set(local.profiles.map((pr) => local.current[pr.id]?.id).filter(Boolean));

    const toMove = eventsToMove(local, inAccount, moved);

    if (toMove.length === 0) return;
    moving.current = true;

    void (async () => {
      try {
        // rows first: a photo may only be stored under an event that exists
        await applyOps(
          toMove.flatMap((pt) => diffParty(null, pt)),
          { groupId: gid, userId, archivedIds: new Set(toMove.map((pt) => pt.id)) },
        );

        for (const pt of toMove) {
          for (const photo of pt.photos ?? []) {
            const blob = await getPhotoBlob(photo.id).catch(() => null);
            if (blob) await uploadPhoto(receiptPath(pt.id, photo.id), blob).catch(() => undefined);
          }
        }

        localStorage.setItem(MOVED_KEY, JSON.stringify([...moved, ...toMove.map((pt) => pt.id)]));

        const open = toMove.find((pt) => openOnDevice.has(pt.id));
        if (open) reopenAfterMove.current = open.id;
        await cloud.reload();

        setToast(
          `Moved ${toMove.length} ${toMove.length === 1 ? 'event' : 'events'} from this device into your account`,
        );
      } catch {
        setToast('Could not move the events on this device yet — they are safe here, and will be tried again');
      } finally {
        moving.current = false;
      }
    })();
    // store is read for what the account already has; reacting to every edit is not wanted
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [usingCloud, cloud.status, cloud.activeGroupId, cloud.user]);

  // Once the account has been re-read, open what was open on the device — but
  // only over an empty workbench, never over something already in progress.
  useEffect(() => {
    const id = reopenAfterMove.current;
    if (!id || !usingCloud || cloud.status !== 'ready' || !cloud.activeGroupId) return;
    const gid = cloud.activeGroupId;
    if (!(store.history[gid] ?? []).some((p) => p.id === id)) return;
    reopenAfterMove.current = null;
    if (isWorthKeeping(store.current[gid])) return;
    setStore((prev) => reopenFromHistory(prev, gid, id));
  }, [store, usingCloud, cloud.status, cloud.activeGroupId]);

  // An invite link puts you into someone else's events.
  useEffect(() => {
    if (!usingCloud || cloud.status !== 'ready') return;
    // `crew` is the older spelling; links already sent out keep working.
    const params = new URLSearchParams(window.location.search);
    const code = params.get('group') ?? params.get('crew');
    if (!code) return;
    history.replaceState(null, '', window.location.pathname);
    void cloud.joinGroup(code);
  }, [usingCloud, cloud]);

  // Deleting a party or trimming history can strand image blobs in IndexedDB.
  // One sweep per load keeps them from accumulating forever.
  useEffect(() => {
    if (!loaded) return;
    void sweepOrphans(referencedPhotoIds(store));
    // deliberately once per load, not on every store change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2600);
    return () => clearTimeout(t);
  }, [toast]);

  /* ── derived ─────────────────────────────────────────────────── */
  const profileId = store.activeProfileId;
  const profile = store.profiles.find((p) => p.id === profileId) ?? store.profiles[0];
  const profileIndex = Math.max(0, store.profiles.findIndex((p) => p.id === profileId));
  const party = store.current[profileId];
  const historyList = store.history[profileId] ?? [];
  const presets = store.presets[profileId] ?? [];

  const chipName = usingCloud
    ? ((cloud.user?.user_metadata?.full_name as string | undefined)?.split(' ')[0] ??
      cloud.user?.email?.split('@')[0] ??
      'You')
    : (profile?.name ?? '?');

  const result = useMemo(() => computeSplit(party), [party]);

  // Who is on this event, for the faces in the header.
  useEffect(() => {
    if (!usingCloud || cloud.status !== 'ready' || !party.id) {
      setAccess([]);
      return;
    }
    let alive = true;
    listEventAccess(party.id)
      .then((found) => {
        if (alive) setAccess(found);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [usingCloud, cloud.status, party.id, modal]);


  /**
   * What a link can do is a question for the database, not for the token: an edit
   * link is only an edit link once somebody is signed in. Asked again whenever the
   * session changes, so coming back from Google unlocks the page on the spot, and
   * anything short of a confirmed "edit" leaves it read-only.
   */
  useEffect(() => {
    const token = shareMode?.token;
    if (!token || shareMode?.role !== 'edit') return;

    let alive = true;
    void shareCapability(token)
      .then((cap) => {
        if (!alive) return;
        setShareMode((prev) =>
          prev && prev.token === token ? { ...prev, signInToEdit: cap !== 'edit' } : prev,
        );
      })
      .catch(() => undefined);

    return () => {
      alive = false;
    };
  }, [shareMode?.token, shareMode?.role, cloud.user]);

  // Someone holding an edit link: push just their party, through the token.
  useEffect(() => {
    if (shareMode?.role !== 'edit' || shareMode.signInToEdit) return;
    const base = sharedBase.current;
    if (!base) return;

    const ops = diffParty(base, party);
    if (ops.length === 0) return;

    const timer = setTimeout(() => {
      writeSharedParty(shareMode.token, ops)
        .then(() => {
          sharedBase.current = party;
        })
        .catch(() => setToast('Could not save — the link may have been revoked'));
    }, 700);

    return () => clearTimeout(timer);
  }, [party, shareMode]);
  const cur = currencyOf(party.currencyCode);
  // Every place on this person's other events — open or in history, any profile
  // or workspace on this device — so a place used before is a tap away. Signed
  // in, this comes from the account, so it follows them to another phone.
  const knownPlaces: KnownPlace[] = useMemo(() => {
    if (shareMode) return [];
    const events = Object.keys(store.current).flatMap((k) => [store.current[k], ...(store.history[k] ?? [])]);
    return events
      .filter((ev): ev is Party => !!ev && ev.id !== party.id)
      .flatMap((ev) =>
        (ev.trip?.days ?? []).flatMap((d) =>
          d.stops.map((st) => ({ name: st.name, lat: st.lat, lng: st.lng, at: ev.updatedAt, from: partyLabel(ev) })),
        ),
      );
  }, [store, party.id, shareMode]);

  const tripStopCount = (party.trip?.days ?? []).reduce((n, d) => n + d.stops.length, 0);

  const hues = useMemo(() => {
    const map: Record<string, number> = {};
    party.people.forEach((p, i) => {
      map[p.id] = hueForIndex(i);
    });
    return map;
  }, [party.people]);

  const hueOf = useCallback((id: string) => hues[id] ?? 210, [hues]);

  const usageOf = useCallback(
    (id: string) => party.items.filter((i) => i.payerId === id || i.bearerIds.includes(id)).length,
    [party.items],
  );

  /* ── party edits ─────────────────────────────────────────────── */
  const updateParty = useCallback(
    (fn: (p: Party) => Party) => {
      if (readOnly) return;
      setStore((prev) => updateCurrent(prev, prev.activeProfileId, fn));
    },
    [readOnly],
  );

  const addPeople = (names: string[]) =>
    updateParty((p) => ({
      ...p,
      people: [...p.people, ...names.map((name) => ({ id: uid(), name }))],
    }));

  const renamePerson = (id: string, name: string) =>
    updateParty((p) => ({
      ...p,
      people: p.people.map((x) => (x.id === id ? { ...x, name } : x)),
    }));

  const removePerson = (id: string) =>
    updateParty((p) => ({
      ...p,
      people: p.people.filter((x) => x.id !== id),
      // Any note about money moving to or from this person goes with them.
      repayments: Object.fromEntries(
        Object.entries(p.repayments ?? {}).filter(([key]) => !key.split('>').includes(id)),
      ),
      items: p.items.map((item) => {
        const { [id]: _dropped, ...weights } = item.weights ?? {};
        return {
          ...item,
          payerId: item.payerId === id ? null : item.payerId,
          bearerIds: item.bearerIds.filter((b) => b !== id),
          weights,
        };
      }),
    }));

  /* ── photos ──────────────────────────────────────────────────── */
  const addPhotos = async (files: File[]) => {
    setPhotoBusy((n) => n + files.length);
    for (const file of files) {
      const id = uid();
      try {
        const saved = await savePhoto(file, id);

        if (usingCloud) {
          const blob = await getPhotoBlob(id, 'full');
          if (blob) await uploadPhoto(receiptPath(party.id, id), blob);
        }

        updateParty((p) =>
          addPhotoMeta(p, {
            id: saved.id,
            expenseId: null,
            w: saved.w,
            h: saved.h,
            bytes: saved.bytes,
            addedAt: saved.addedAt,
          }),
        );
      } catch {
        setToast('That image could not be saved — storage may be full');
      } finally {
        setPhotoBusy((n) => Math.max(0, n - 1));
      }
    }
  };

  const removePhoto = async (photoId: string) => {
    const remaining = (party.photos ?? []).filter((p) => p.id !== photoId);
    setPhotoIndex(remaining.length === 0 ? null : (i) => (i === null ? null : Math.min(i, remaining.length - 1)));
    updateParty((p) => removePhotoMeta(p, photoId));
    await deletePhoto(photoId).catch(() => undefined);
    if (usingCloud) await removePhoto_cloud(receiptPath(party.id, photoId)).catch(() => undefined);
  };

  const linkPhoto = (photoId: string, expenseId: string | null) =>
    updateParty((p) => linkPhotoToExpense(p, photoId, expenseId));

  /* ── payment details ─────────────────────────────────────────── */
  const payeeForPerson = useCallback(
    (personId: string): Payee | null => {
      const person = party.people.find((p) => p.id === personId);
      if (!person) return null;

      // Someone holding a link has none of this device's payment details, and
      // should not: what they get is what came with the event itself.
      if (shareMode) {
        const key = person.name.trim().toLowerCase();
        const found = sharedPayees.find((y) => y.name.trim().toLowerCase() === key) ?? null;
        return hasPaymentDetails(found) ? found : null;
      }

      const found = lookupPayee(store, profileId, person.name);
      return hasPaymentDetails(found) ? found : null;
    },
    [party.people, store, profileId, shareMode, sharedPayees],
  );

  const setMemberQr = async (personId: string, file: File) => {
    const person = party.people.find((p) => p.id === personId);
    if (!person) return;

    const previous = lookupPayee(store, profileId, person.name)?.qrPhotoId ?? null;
    const id = uid();

    setPhotoBusy((n) => n + 1);
    try {
      await savePhoto(file, id, QR_ENCODE);

      if (usingCloud && cloud.activeGroupId) {
        const blob = await getPhotoBlob(id, 'full');
        if (blob) await uploadPhoto(groupPath(cloud.activeGroupId, id), blob);
      }

      setStore((prev) => setPayee(prev, prev.activeProfileId, person.name, { qrPhotoId: id }));
      if (previous) await deletePhoto(previous).catch(() => undefined);
      setToast(`Saved ${person.name}'s QR`);
    } catch {
      setToast('That image could not be saved');
    } finally {
      setPhotoBusy((n) => Math.max(0, n - 1));
    }
  };

  const clearMemberQr = async (personId: string) => {
    const person = party.people.find((p) => p.id === personId);
    if (!person) return;
    const previous = lookupPayee(store, profileId, person.name)?.qrPhotoId ?? null;
    setStore((prev) => setPayee(prev, prev.activeProfileId, person.name, { qrPhotoId: null }));
    if (previous) {
      await deletePhoto(previous).catch(() => undefined);
      if (usingCloud && cloud.activeGroupId) {
        await removePhoto_cloud(groupPath(cloud.activeGroupId, previous)).catch(() => undefined);
      }
    }
  };

  const setMemberPromptPay = (personId: string, value: string) => {
    const person = party.people.find((p) => p.id === personId);
    if (!person) return;
    setStore((prev) =>
      setPayee(prev, prev.activeProfileId, person.name, { promptPayId: value || null }),
    );
  };

  /**
   * A repayment is a note against one suggested payment — "M has already given Q
   * 500" — and deliberately not an input to the split. Feeding it back would
   * reshuffle who-pays-whom on every keystroke and leave the proof describing a
   * different set of numbers than the receipts do.
   */
  const repaidFor = useCallback(
    (fromId: string, toId: string) => party.repayments?.[repaymentKey(fromId, toId)] ?? 0,
    [party.repayments],
  );

  const setRepaid = useCallback(
    (fromId: string, toId: string, amountPaid: number) =>
      updateParty((p) => {
        const key = repaymentKey(fromId, toId);
        const next = { ...(p.repayments ?? {}) };
        // Zero is the absence of a repayment, not a repayment of nothing: storing
        // it would leave rows behind for pairs that no longer owe each other.
        if (amountPaid <= 0) delete next[key];
        else next[key] = amountPaid;
        return { ...p, repayments: next };
      }),
    [updateParty],
  );

  /**
   * Amounts live in minor units, so moving between a 2-decimal currency and a
   * 0-decimal one has to rescale them — otherwise ฿400 would reappear as ¥40,000.
   */
  const changeCurrency = (code: string) =>
    updateParty((p) => {
      const from = currencyOf(p.currencyCode).decimals;
      const to = currencyOf(code).decimals;
      if (from === to) return { ...p, currencyCode: code };
      return {
        ...p,
        currencyCode: code,
        items: p.items.map((i) => ({ ...i, amount: rescaleAmount(i.amount, from, to) })),
      };
    });

  const openNewExpense = (presetName?: string) => {
    const lastPayer = party.items.length > 0 ? party.items[party.items.length - 1].payerId : null;
    const payerId =
      lastPayer && party.people.some((p) => p.id === lastPayer)
        ? lastPayer
        : (party.people[0]?.id ?? null);

    setSheet({
      isNew: true,
      draft: {
        id: uid(),
        name: presetName ?? '',
        amount: 0,
        payerId,
        bearerIds: party.people.map((p) => p.id),
        weights: {},
        extras: {},
      },
    });
  };

  /**
   * The road trip hands its fuel over as a draft. It goes through the same sheet
   * as any expense — who filled up, who shares — because that is a decision the
   * map cannot make. If the fuel is already on the bill, that expense is opened
   * with the new figure rather than a second one being made.
   */
  const openFuelExpense = (draft: { name: string; amount: number }) => {
    const linked = party.items.find((i) => i.id === party.trip.fuel.expenseId);
    if (linked) {
      setSheet({ isNew: false, fuel: true, draft: { ...linked, name: draft.name, amount: draft.amount } });
      return;
    }
    const lastPayer = party.items.length > 0 ? party.items[party.items.length - 1].payerId : null;
    setSheet({
      isNew: true,
      fuel: true,
      draft: {
        id: uid(),
        name: draft.name,
        amount: draft.amount,
        payerId:
          lastPayer && party.people.some((p) => p.id === lastPayer) ? lastPayer : (party.people[0]?.id ?? null),
        bearerIds: party.people.map((p) => p.id),
        weights: {},
        extras: {},
      },
    });
  };

  const openExpense = (id: string) => {
    const item = party.items.find((i) => i.id === id);
    if (item) setSheet({ draft: item, isNew: false });
  };

  const saveExpense = (item: Item) => {
    const fromTrip = !!sheet?.fuel;
    updateParty((p) => ({
      ...p,
      items: p.items.some((i) => i.id === item.id)
        ? p.items.map((i) => (i.id === item.id ? item : i))
        : [...p.items, item],
      // Remember which expense the fuel became, so pressing the button again
      // updates it instead of adding a second one.
      trip: fromTrip ? setFuel(p.trip, { expenseId: item.id }) : p.trip,
    }));
    setSuggestions((prev) => prev.filter((n) => n.toLowerCase() !== item.name.trim().toLowerCase()));
    setSheet(null);
  };

  const deleteExpense = () => {
    if (!sheet) return;
    const id = sheet.draft.id;
    updateParty((p) => ({
      ...p,
      items: p.items.filter((i) => i.id !== id),
      trip: p.trip.fuel.expenseId === id ? setFuel(p.trip, { expenseId: null }) : p.trip,
    }));
    setSheet(null);
  };

  /* ── profiles ────────────────────────────────────────────────── */
  const doSwitchProfile = (id: string) => {
    const switched = switchProfile(store, id);
    const { store: next, archived } = startSession(switched, id);
    setStore(next);
    setSuggestions([]);
    setModal(null);
    setToast(
      archived
        ? `“${partyLabel(archived)}” saved · switched user`
        : `Switched to ${next.profiles.find((p) => p.id === id)?.name ?? 'user'}`,
    );
  };

  const doAddProfile = (name: string) => {
    setStore(addProfile(store, name));
    setSuggestions([]);
    setModal(null);
    setToast(`${name} added`);
  };

  /* ── history ─────────────────────────────────────────────────── */
  const openFromHistory = (id: string) => {
    setStore(reopenFromHistory(store, profileId, id));
    setSuggestions([]);
    setModal(null);
    setView('setup');
    setToast('Back on the workbench');
  };

  const startNewParty = () => {
    const keeping = isWorthKeeping(party);
    setStore(archiveCurrent(store, profileId));
    setSuggestions([]);
    setMenuOpen(false);
    setView('setup');
    setToast(keeping ? 'Saved to history — fresh sheet ready' : 'Fresh sheet ready');
  };

  const discardParty = () => {
    const message = usingCloud
      ? 'Delete this event? It goes from your history only — anyone you shared it with keeps theirs.'
      : 'Delete this event without saving it to history?';
    if (!window.confirm(message)) return;
    void deletePhotos((party.photos ?? []).map((p) => p.id));
    setStore(setCurrent(store, profileId, newParty(party.currencyCode)));
    setSuggestions([]);
    setMenuOpen(false);
    setView('setup');
  };

  /* ── presets ─────────────────────────────────────────────────── */
  const applyPresetById = (id: string) => {
    const preset = presets.find((p) => p.id === id);
    if (!preset) return;
    setStore(updateCurrent(store, profileId, (p) => applyPreset(p, preset)));
    setSuggestions(preset.itemNames);
    setModal(null);
    setToast(`${preset.name} — ${preset.people.length} people added`);
  };

  const savePreset = (name: string) => {
    setStore(addPreset(store, profileId, presetFromParty(party, name)));
    setToast(`Group “${name}” saved`);
  };

  /* ── sharing ─────────────────────────────────────────────────── */
  const write = async (text: string, okMessage: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setToast(okMessage);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        setToast(okMessage);
      } catch {
        setToast('Copy failed — select the text manually');
      }
      document.body.removeChild(ta);
    }
  };

  const summaryText = () => {
    const money = (v: number) => formatMoney(v, party.currencyCode);
    const nameOf = (id: string) => party.people.find((p) => p.id === id)?.name ?? '?';
    const lines: string[] = [];

    lines.push(`${partyLabel(party)} — ${relativeDate(party.date)}`);
    lines.push(`${money(result.total)} total`);
    lines.push('');
    lines.push('WHO PAYS WHOM');
    if (result.transfers.length === 0) {
      lines.push('Everyone is square.');
    } else {
      for (const t of result.transfers) {
        const { paid, left } = repaymentView(t.amount, repaidFor(t.fromId, t.toId));
        const who = `${nameOf(t.fromId)} → ${nameOf(t.toId)}`;
        // Pasted into a group chat, this has to say what is still outstanding —
        // otherwise someone pays a bill twice on the strength of an old message.
        if (paid <= 0) lines.push(`${who}  ${money(t.amount)}`);
        else if (left === 0) lines.push(`${who}  ${money(t.amount)} — paid`);
        else lines.push(`${who}  ${money(left)} left (of ${money(t.amount)}, ${money(paid)} paid)`);
      }
    }
    lines.push('');
    lines.push('EACH PERSON');
    for (const p of party.people) {
      const net = result.net[p.id] ?? 0;
      const tag = net > 0 ? `gets back ${money(net)}` : net < 0 ? `owes ${money(-net)}` : 'settled';
      lines.push(
        `${p.name}: cost ${money(result.owed[p.id] ?? 0)}, paid ${money(result.paid[p.id] ?? 0)} → ${tag}`,
      );
    }
    lines.push('');
    lines.push('EXPENSES');
    for (const b of result.breakdowns) {
      const who = b.bearers.map((x) => x.name).join(', ');
      lines.push(
        `${b.item.name}: ${money(b.item.amount)} paid by ${b.payer?.name ?? '?'} — split between ${who}`,
      );
    }
    return lines.join('\n');
  };

  const copySummary = () => write(summaryText(), 'Summary copied');

  const openShare = () => {
    setShareUrl(buildShareUrl(party, profile?.name));
    setMenuOpen(false);
    setModal('share');
    setInviteUrl(null);
    setViewUrl(null);

    if (!usingCloud) return;

    // The sheet offers both links as buttons, so both codes have to exist by the
    // time it is shown. They are revocable, and asking again returns the same one,
    // so this does not multiply codes.
    //
    // Listing comes after the minting, not alongside it: run them together and a
    // first-time share can list the codes before they have been made, leaving a
    // button at the top handing out a link while the card below says there is no
    // code yet. They are the same link and must never look like two different
    // things.
    void (async () => {
      const [edit, view] = await Promise.all([
        eventShareCode(party.id, 'edit').catch(() => null),
        eventShareCode(party.id, 'view').catch(() => null),
      ]);

      const origin = window.location.origin;
      setInviteUrl(edit ? eventCodeUrl(origin, edit) : null);
      setViewUrl(view ? eventCodeUrl(origin, view) : null);

      const minted: EventCode[] = [];
      if (edit) minted.push({ token: edit, role: 'edit' });
      if (view) minted.push({ token: view, role: 'view' });

      try {
        setCloudLinks(withCodes(await listShareLinks(party.id), minted));
      } catch {
        setCloudLinks(withCodes([], minted));
      }
    })();
  };

  const addShareLink = async (role: 'view' | 'edit') => {
    if (!usingCloud) return;
    try {
      const token = await eventShareCode(party.id, role);
      setCloudLinks((prev) =>
        prev.some((l) => l.role === role) ? prev : [...prev, { token, role }],
      );
      await write(token, `${role === 'edit' ? 'Edit' : 'View'} code copied`);
    } catch {
      setToast('Could not make a code for this event');
    }
  };

  const dropShareLink = async (role: 'view' | 'edit') => {
    setCloudLinks((prev) => prev.filter((l) => l.role !== role));
    if (role === 'edit') setInviteUrl(null);
    if (role === 'view') setViewUrl(null);
    await revokeEventShare(party.id, role).catch(() => setToast('Could not revoke that code'));
  };

  /* ── importing a shared party ────────────────────────────────── */
  const openShared = () => {
    if (!incoming) return;
    let next = store;
    if (isWorthKeeping(party)) {
      next = saveToHistory(next, profileId, { ...party, updatedAt: Date.now() });
    }
    next = setCurrent(next, profileId, incoming.party);
    setStore(next);
    setIncoming(null);
    setSuggestions([]);
    setView('setup');
    setToast('Shared event opened');
  };

  const saveSharedOnly = () => {
    if (!incoming) return;
    setStore(saveToHistory(store, profileId, incoming.party));
    setIncoming(null);
    setToast('Saved to history');
  };

  /* ── render ──────────────────────────────────────────────────── */

  // Before there is anywhere to put the data, the app is one screen: sign in,
  // then pick a Group. Choosing to stay local skips all of it for good.
  /** The way back out of local-only. The device's data stays put and is offered up after. */
  /**
   * Leave "on this device only" for the account. Signing in is only half of it:
   * the device also has to stop choosing local, or Google sends you back signed
   * in to an app still running on local data, with the Sign in button still up.
   * Already signed in — say you chose local while the server was down — and
   * there is nothing to sign in to: just switch.
   */
  const leaveLocalMode = () => {
    localStorage.removeItem(MODE_KEY);
    setLocalOnly(false);
    setHoldForLocal(false);
    setModal(null);
    if (!cloud.user) void cloud.signIn();
  };

  const chooseLocal = () => {
    localStorage.setItem(MODE_KEY, 'local');
    setLocalOnly(true);
    const { store: saved } = loadStore();
    const { store: next } = startSession(saved, saved.activeProfileId);
    setStore(next);
  };

  if (shareLoading) return <CloudLoading label="Opening the shared event…" />;

  if (usingCloud && cloud.status !== 'ready') {
    if (cloud.status === 'loading') {
      return <CloudLoading label={cloud.user ? 'Loading your events…' : 'Just a moment…'} />;
    }
    return (
      <CloudGate
        error={badCode ? 'That code does not open anything — check it and try again.' : cloud.error}
        signInFailed={signInFailed}
        origin={typeof window === 'undefined' ? '' : window.location.origin}
        onSignIn={() => {
          setSignInFailed(false);
          setBadCode(false);
          void cloud.signIn();
        }}
        onStayLocal={chooseLocal}
      />
    );
  }

  return (
    <div className="shell" data-view={view}>
      <header className="topbar">
        <div className="topbar-row">
          <span className="brand">
            <span className="brand-mark">
              <PartyIcon size={17} />
            </span>
            <span className="brand-name">
              Bros<span>Payday</span>
            </span>
          </span>

          <span className="topbar-spacer" />

          {usingCloud && access.length > 0 && !shareMode && (
            <button
              type="button"
              className="access-chip"
              onClick={() => setModal('access')}
              aria-label={`${access.filter((p) => !p.isBanned).length} people can edit this event`}
            >
              <span className="stack">
                {access
                  .filter((p) => !p.isBanned)
                  .slice(0, 3)
                  .map((p, i) => (
                    <Avatar key={p.userId} name={p.name} hue={hueForIndex(i)} size="xs" />
                  ))}
                {access.filter((p) => !p.isBanned).length > 3 && (
                  <span className="more">+{access.filter((p) => !p.isBanned).length - 3}</span>
                )}
              </span>
            </button>
          )}

          {/* Not rendered at all inside a shared event: none of it is theirs, and
              the menu in particular could start, archive or delete somebody
              else's night from a link. */}
          {!shareMode && (
            <button
              type="button"
              className="icon-btn"
              onClick={() => setModal('history')}
              aria-label={`History — ${historyList.length} saved`}
            >
              <Clock />
              {historyList.length > 0 && <span className="dot-badge" />}
            </button>
          )}

          {/* A link is a one-way door without this. Every other control up here is
              hidden in share mode, so somebody who opened a code had no way back
              to their own events except editing the address bar. */}
          {shareMode && (
            <button
              type="button"
              className="leave-chip"
              onClick={() => {
                window.location.href = `${window.location.origin}/`;
              }}
            >
              <X size={14} />
              Back to my events
            </button>
          )}

          {/* Nobody signed in: the way to do it sits next to whoever is making the
              event, not buried two taps deep in a sheet. */}
          {cloud.configured && !usingCloud && !shareMode && (
            <button
              type="button"
              className="signin-chip"
              onClick={leaveLocalMode}
              aria-label={cloud.user ? 'Use your account instead of this device' : 'Sign in with Google'}
            >
              <GoogleMark size={14} />
              {/* signed in already, still on device data: offer the switch, not a sign-in */}
              <span className="signin-chip-text">{cloud.user ? 'Use account' : 'Sign in'}</span>
            </button>
          )}

          {!shareMode && (
          <button
            type="button"
            className="profile-btn"
            onClick={() => setModal('profiles')}
            aria-label={`Signed in as ${profile?.name ?? 'user'} — switch user`}
          >
            <Avatar name={chipName} hue={hueForIndex(usingCloud ? 0 : profileIndex)} size="xs" />
            <span className="profile-name">{chipName}</span>
            {usingCloud && cloud.syncing && <span className="sync-dot" aria-label="saving" />}
            <Chevron size={14} />
          </button>
          )}

          {!shareMode && (
          <span className="menu-wrap">
            <button
              type="button"
              className="icon-btn"
              onClick={() => setMenuOpen((v) => !v)}
              aria-label="More options"
              aria-expanded={menuOpen}
            >
              <Dots />
            </button>

            {menuOpen && (
              <>
                <span className="menu-scrim" onClick={() => setMenuOpen(false)} />
                <span className="menu" role="menu">
                  <span
                    className="row-between"
                    style={{ padding: '4px 10px 8px', fontSize: 13, color: 'var(--text-dim)' }}
                  >
                    Currency
                    <select
                      className="cur-select"
                      value={party.currencyCode}
                      onChange={(e) => changeCurrency(e.target.value)}
                      aria-label="Currency"
                    >
                      {CURRENCIES.map((c) => (
                        <option key={c.code} value={c.code}>
                          {c.symbol} {c.code}
                        </option>
                      ))}
                    </select>
                  </span>
                  <span className="sep" />
                  <button type="button" className="feature" onClick={openShare}>
                    <Share /> Share this event
                  </button>
                  <button type="button" className="feature" onClick={startNewParty}>
                    <Plus /> Save &amp; start new event
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMenuOpen(false);
                      void copySummary();
                    }}
                  >
                    <Copy /> Copy summary for chat
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMenuOpen(false);
                      setModal('presets');
                    }}
                  >
                    <Bookmark /> Groups
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMenuOpen(false);
                      setModal('opencode');
                    }}
                  >
                    <Inbox /> View/Join Event with a code
                  </button>
                  <span className="sep" />
                  <button type="button" className="danger" onClick={discardParty}>
                    <Trash /> Delete this event
                  </button>
                </span>
              </>
            )}
          </span>
          )}
        </div>
      </header>

      {shareMode && (
        <div className={`share-bar${shareMode.signInToEdit ? ' needs-signin' : ''}`}>
          <span>
            {shareMode.signInToEdit
              ? 'You were invited to edit this. Sign in and your changes will be saved — and signed.'
              : readOnly
                ? 'Someone shared this with you to look at.'
                : 'You can add what you bought — everything saves back to them.'}
          </span>
          {shareMode.signInToEdit ? (
            <button
              type="button"
              className="btn sm primary"
              onClick={() => void cloud.signIn(window.location.pathname + window.location.search)}
            >
              <GoogleMark size={14} />
              Sign in to edit
            </button>
          ) : (
            <span className={readOnly ? 'pill' : 'pill accent'}>
              {readOnly ? 'View only' : 'Can edit'}
            </span>
          )}
        </div>
      )}

      <PartyHeader
        title={party.title}
        date={party.date}
        onTitle={(v) => updateParty((p) => ({ ...p, title: v }))}
        onDate={(v) => updateParty((p) => ({ ...p, date: v }))}
        readOnly={!!shareMode}
      />

      <nav className="switch" role="tablist" aria-label="Sections">
        <button
          type="button"
          role="tab"
          aria-selected={view === 'setup'}
          onClick={() => setView('setup')}
        >
          Setup
          <span className="count">{party.items.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'results'}
          onClick={() => setView('results')}
        >
          Result
          <span className="count">{result.transfers.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'trip'}
          onClick={() => setView('trip')}
        >
          <MapIcon size={15} />
          Road Trip
          {tripStopCount > 0 && <span className="count">{tripStopCount}</span>}
        </button>
      </nav>

      {/* On a wide screen the bill is one view, so there are two choices, not three. */}
      <nav className="mode-switch" role="tablist" aria-label="Sections">
        <button
          type="button"
          role="tab"
          aria-selected={view !== 'trip'}
          onClick={() => setView('setup')}
        >
          <Receipt size={16} />
          Bill
          <span className="count">{party.items.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'trip'}
          onClick={() => setView('trip')}
        >
          <MapIcon size={16} />
          Road Trip
          {tripStopCount > 0 && <span className="count">{tripStopCount}</span>}
        </button>
      </nav>

      {view === 'trip' && (
        <TripView
          trip={party.trip}
          peopleCount={party.people.length}
          currencyCode={party.currencyCode}
          readOnly={readOnly}
          fuelExpenseAmount={party.items.find((i) => i.id === party.trip.fuel.expenseId)?.amount ?? null}
          onChange={(fn) => updateParty((p) => ({ ...p, trip: fn(p.trip) }))}
          onFuelExpense={openFuelExpense}
          onToast={setToast}
          knownPlaces={knownPlaces}
        />
      )}

      <main className="columns">
        <div className="col-setup">
          <PeoplePanel
            people={party.people}
            presets={presets}
            hueOf={hueOf}
            usageOf={usageOf}
            onAdd={addPeople}
            onRename={renamePerson}
            onRemove={removePerson}
            onApplyPreset={applyPresetById}
            onManagePresets={() => setModal('presets')}
            onOpenMember={setMemberId}
            hasPayment={(id) => !!payeeForPerson(id)}
            readOnly={readOnly}
          />
          <ExpenseList
            items={party.items}
            people={party.people}
            currencyCode={party.currencyCode}
            hueOf={hueOf}
            onOpen={openExpense}
            onAdd={openNewExpense}
            canAdd={party.people.length > 0}
            suggestions={suggestions}
            photoCountFor={(id) => photosForExpense(party, id).length}
            readOnly={readOnly}
          />
          {(!readOnly || (party.photos ?? []).length > 0) && (
            <PhotoShelf
              photos={party.photos ?? []}
              items={party.items}
              busy={photoBusy}
              onAdd={(files) => void addPhotos(files)}
              onOpen={(id) => setPhotoIndex((party.photos ?? []).findIndex((p) => p.id === id))}
              readOnly={readOnly}
            />
          )}
        </div>

        <div className="col-results">
          <Results
            result={result}
            people={party.people}
            currencyCode={party.currencyCode}
            hueOf={hueOf}
            onCopy={copySummary}
            repayments={party.repayments ?? {}}
            onRepaid={setRepaid}
            payeeFor={payeeForPerson}
            onOpenPay={setPayFor}
            readOnly={readOnly}
          />
          <Proof
            result={result}
            people={party.people}
            currencyCode={party.currencyCode}
            hueOf={hueOf}
          />
        </div>
      </main>

      <div className="dock" hidden={readOnly || view === 'trip'}>
        <div className="dock-inner">
          {view === 'setup' ? (
            <button
              type="button"
              className="btn primary block"
              onClick={() => openNewExpense()}
              disabled={party.people.length === 0}
            >
              <Plus />
              Add expense
            </button>
          ) : (
            <>
              <button
                type="button"
                className="btn"
                onClick={copySummary}
                disabled={party.items.length === 0}
              >
                <Copy />
                Copy
              </button>
              <button
                type="button"
                className="btn primary block"
                onClick={openShare}
                disabled={party.items.length === 0}
              >
                <Share />
                Share this party
              </button>
            </>
          )}
        </div>
      </div>

      {sheet && (
        <ExpenseSheet
          draft={sheet.draft}
          isNew={sheet.isNew}
          people={party.people}
          currencyCode={party.currencyCode}
          hueOf={hueOf}
          onSave={saveExpense}
          onDelete={deleteExpense}
          onClose={() => setSheet(null)}
          readOnly={readOnly}
          onSignIn={
            shareMode?.signInToEdit
              ? () => void cloud.signIn(window.location.pathname + window.location.search)
              : undefined
          }
        />
      )}

      {modal === 'profiles' && usingCloud && (
        <AccountSheet
          userName={
            (cloud.user?.user_metadata?.full_name as string | undefined) ??
            cloud.user?.email?.split('@')[0] ??
            'You'
          }
          userEmail={cloud.user?.email ?? ''}
          spaces={cloud.groups}
          activeId={cloud.activeGroupId}
          onSwitch={(id) => {
            cloud.switchGroup(id);
            setModal(null);
          }}
          onSignOut={() => void cloud.signOut()}
          onClose={() => setModal(null)}
        />
      )}

      {modal === 'profiles' && !usingCloud && (
        <ProfileSheet
          profiles={store.profiles}
          activeId={profileId}
          history={store.history}
          current={store.current}
          onSwitch={doSwitchProfile}
          onAdd={doAddProfile}
          onRename={(id, name) => setStore((prev) => renameProfile(prev, id, name))}
          onDelete={(id) => setStore((prev) => deleteProfile(prev, id))}
          onSignIn={cloud.configured ? leaveLocalMode : undefined}
          onClose={() => setModal(null)}
        />
      )}

      {modal === 'history' && (
        <HistorySheet
          parties={historyList}
          onOpen={openFromHistory}
          onDelete={(id) => setStore((prev) => deleteFromHistory(prev, profileId, id))}
          sharedDelete={usingCloud}
          onClose={() => setModal(null)}
        />
      )}

      {modal === 'presets' && (
        <PresetSheet
          presets={presets}
          party={party}
          onApply={applyPresetById}
          onSave={savePreset}
          onDelete={(id) => setStore((prev) => deletePreset(prev, profileId, id))}
          onRename={(id, name) => setStore((prev) => renamePreset(prev, profileId, id, name))}
          onClose={() => setModal(null)}
        />
      )}

      {modal === 'opencode' && <OpenCodeSheet onClose={() => setModal(null)} />}

      {modal === 'access' && usingCloud && (
        <AccessSheet
          partyId={party.id}
          currencyCode={party.currencyCode}
          viewerId={cloud.user?.id ?? null}
          onToast={setToast}
          onClose={() => setModal(null)}
        />
      )}

      {modal === 'share' && (
        <ShareSheet
          party={party}
          url={shareUrl}
          summary={summaryText()}
          sharedBy={profile?.name ?? 'a friend'}
          cloudLinks={usingCloud ? cloudLinks : null}
          inviteUrl={inviteUrl}
          viewUrl={viewUrl}
          onCreateLink={(role) => void addShareLink(role)}
          onRevokeLink={(role) => void dropShareLink(role)}
          onCopySummary={copySummary}
          onCopyText={(text, message) => void write(text, message)}
          onClose={() => setModal(null)}
          onSignIn={cloud.configured && !usingCloud ? leaveLocalMode : undefined}
        />
      )}

      {memberId &&
        (() => {
          const person = party.people.find((p) => p.id === memberId);
          if (!person) return null;
          return (
            <MemberSheet
              person={person}
              hue={hueOf(person.id)}
              payee={lookupPayee(store, profileId, person.name)}
              uses={usageOf(person.id)}
              busy={photoBusy > 0}
              onRename={(name) => renamePerson(person.id, name)}
              onSetQrImage={(file) => void setMemberQr(person.id, file)}
              onClearQrImage={() => void clearMemberQr(person.id)}
              onSetPromptPay={(value) => setMemberPromptPay(person.id, value)}
              onRemove={() => {
                removePerson(person.id);
                setMemberId(null);
              }}
              onClose={() => setMemberId(null)}
              readOnly={readOnly}
            />
          );
        })()}

      {payFor &&
        (() => {
          const from = party.people.find((p) => p.id === payFor.fromId);
          const to = party.people.find((p) => p.id === payFor.toId);
          if (!from || !to) return null;
          const alreadyPaid = repaidFor(payFor.fromId, payFor.toId);
          const isSettled = repaymentView(payFor.amount, alreadyPaid).done;
          return (
            <PayQrSheet
              from={from}
              to={to}
              amount={payFor.amount}
              currencyCode={party.currencyCode}
              payee={payeeForPerson(to.id)}
              hueFrom={hueOf(from.id)}
              hueTo={hueOf(to.id)}
              paid={alreadyPaid}
              onToggleSettled={() => setRepaid(payFor.fromId, payFor.toId, isSettled ? 0 : payFor.amount)}
              readOnly={readOnly}
              onClose={() => setPayFor(null)}
            />
          );
        })()}

      {photoIndex !== null && (party.photos ?? []).length > 0 && (
        <PhotoViewer
          photos={party.photos ?? []}
          index={Math.min(photoIndex, (party.photos ?? []).length - 1)}
          items={party.items}
          currencyCode={party.currencyCode}
          onIndex={setPhotoIndex}
          onLink={linkPhoto}
          onDelete={(id) => void removePhoto(id)}
          onClose={() => setPhotoIndex(null)}
          readOnly={readOnly}
        />
      )}

      {incoming && (
        <ImportSheet
          shared={incoming}
          onOpen={openShared}
          onSaveOnly={saveSharedOnly}
          onClose={() => setIncoming(null)}
        />
      )}

      {usingCloud && cloud.error && (
        <button type="button" className="toast toast-error" onClick={cloud.dismissError}>
          {cloud.error} — tap to dismiss
        </button>
      )}

      {toast && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}

      <p className="hint" style={{ textAlign: 'center', marginTop: 22, paddingBottom: 6 }}>
        {shareMode
          ? `Shared event · ${
              shareMode.signInToEdit
                ? 'sign in to edit'
                : readOnly
                  ? 'view only'
                  : 'you can add expenses'
            }`
          : usingCloud
            ? `Synced to your account · ${historyList.length} in history`
            : `Saved on this device only · ${historyList.length} in history`}{' '}
        · amounts in {cur.code}
      </p>
    </div>
  );
}

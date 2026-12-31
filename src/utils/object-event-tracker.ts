import { UnstructuredList, WatchEvent } from '../kube-api';
import { genResourceId } from './gen-resource-id';

interface ObjectState {
  /** Events of the object that are still being processed */
  pending: number;
  /** Seq of the last notified event */
  notifiedSeq: number;
  /** The last ADDED or DELETED among the overlapping events */
  membership?: 'ADDED' | 'DELETED';
}

export interface TrackedEvent {
  /**
   * Whether the list of this event may be stored. A late MODIFIED must not add
   * an object back that was deleted meanwhile.
   */
  canStore: (storedList?: UnstructuredList) => boolean;
  /**
   * Whether subscribers may still be told about this event; marks it as
   * notified if so. False once a newer event of the object was notified, so an
   * ADDED overtaken by a MODIFIED is never notified itself.
   */
  claimNotify: () => boolean;
  /** Must be called once the processing of the event ends, however it ends */
  end: () => void;
}

/**
 * Plugins process events asynchronously, so events can finish out of order.
 * Keeps the order per object: events of different objects don't affect each
 * other. The state of an object only lives while its events overlap.
 */
export class ObjectEventTracker {
  private states = new Map<string, ObjectState>();

  /**
   * Start tracking an event. Returns undefined if it has to be dropped: a
   * MODIFIED that arrives while the deletion of its object is processing.
   */
  begin(event: WatchEvent, seq: number): TrackedEvent | undefined {
    const key = genResourceId(event.object);
    const state = this.states.get(key) ?? { pending: 0, notifiedSeq: 0 };
    const isModified = event.type === 'MODIFIED';
    if (isModified && state.membership === 'DELETED') {
      return undefined;
    }

    // The ADDED before this event may not have reached the store yet
    const pendingAddition = state.membership === 'ADDED';
    if (event.type === 'ADDED' || event.type === 'DELETED') {
      state.membership = event.type;
    }
    state.pending++;
    this.states.set(key, state);

    return {
      canStore: storedList => {
        if (!isModified) {
          return true;
        }
        // Deleted while this event was processing, even if the stored list
        // still has the object
        if (state.membership === 'DELETED') {
          return false;
        }
        // No stored list only means that the first list is still processing,
        // not that the object was deleted
        return (
          !storedList ||
          pendingAddition ||
          storedList.items.some(item => genResourceId(item) === key)
        );
      },
      claimNotify: () => {
        if (state.notifiedSeq > seq) {
          return false;
        }
        state.notifiedSeq = seq;
        return true;
      },
      end: () => {
        if (--state.pending === 0) {
          this.states.delete(key);
        }
      },
    };
  }
}

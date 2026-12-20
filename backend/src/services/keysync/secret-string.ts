/**
 * A secret value that cannot leak through logging or serialisation.
 *
 * `toString`, `toJSON` and the Node inspect hook all return `***`; the real
 * value comes out only through {@link SecretString.reveal}, which the
 * keysync module calls in exactly two places: sealing and applying.
 *
 * @module services/keysync/secret-string
 */

import { inspect } from 'util';

const MASK = '***';

/** Holds one secret value. */
export class SecretString {
  readonly #value: string;

  /**
   * @param value - The secret text
   */
  constructor(value: string) {
    this.#value = value;
  }

  /**
   * The real value. Call only where it is sealed or written to Settings.
   *
   * @returns The secret text
   */
  reveal(): string {
    return this.#value;
  }

  /** @returns `***` */
  toString(): string {
    return MASK;
  }

  /** @returns `***` */
  toJSON(): string {
    return MASK;
  }

  /** @returns `***` */
  [inspect.custom](): string {
    return MASK;
  }
}

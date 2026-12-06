import type {
	CommitSocket,
	CommitSocketData,
	UpgradeBodyChunk,
	UpgradeFailure,
	UpgradeResponse
} from './commit-socket.ts';

interface CommitSocketEvents {
	open: [];
	upgrade: [response: UpgradeResponse];
	message: [data: CommitSocketData];
	close: [code: number, reason: CommitSocketData];
	error: [error: Error];
	'unexpected-response': [request: unknown, response: UpgradeFailure];
}

interface UpgradeFailureEvents {
	data: [chunk: UpgradeBodyChunk];
	end: [];
}

class FakeEmitter<Events extends Record<keyof Events, readonly unknown[]>> {
	readonly #listeners: {
		[E in keyof Events]: ((...eventArguments: Events[E]) => void)[];
	};
	constructor(listeners: {
		[E in keyof Events]: ((...eventArguments: Events[E]) => void)[];
	}) {
		this.#listeners = listeners;
	}

	on<E extends keyof Events>(
		event: E,
		listener: (...eventArguments: Events[E]) => void
	): this {
		this.#listeners[event].push(listener);

		return this;
	}

	emit<E extends keyof Events>(event: E, ...eventArguments: Events[E]): void {
		const listeners = this.#listeners[event];
		for (const listener of listeners) {
			listener(...eventArguments);
		}
	}
}

export class FakeCommitSocket
	extends FakeEmitter<CommitSocketEvents>
	implements CommitSocket
{
	private isOpen = false;
	private readonly listening = Promise.withResolvers<undefined>();
	private sendWaiters: ((data: string) => void)[] = [];
	readonly sent: string[] = [];
	closed = false;

	constructor() {
		super({
			open: [],
			upgrade: [],
			message: [],
			close: [],
			error: [],
			'unexpected-response': []
		});
	}

	override on<E extends keyof CommitSocketEvents>(
		event: E,
		listener: (...eventArguments: CommitSocketEvents[E]) => void
	): this {
		super.on(event, listener);

		if (event === 'open') {
			this.listening.resolve(undefined);
		}

		return this;
	}

	/**
	Resolves once the session listens for `open` on this socket, so a test can
	emit `open` on a connection that the session dials later.
	*/
	async connected(): Promise<void> {
		await this.listening.promise;
	}

	override emit<E extends keyof CommitSocketEvents>(
		event: E,
		...eventArguments: CommitSocketEvents[E]
	): void {
		if (event === 'open') {
			this.isOpen = true;
		}

		super.emit(event, ...eventArguments);
	}

	send(data: string): void {
		this.sent.push(data);
		const waiters = this.sendWaiters;
		this.sendWaiters = [];

		for (const waiter of waiters) {
			waiter(data);
		}
	}

	/**
	Resolves with the next message that the session sends on this socket.
	*/
	nextSend(): Promise<string> {
		return new Promise((resolve) => {
			this.sendWaiters.push(resolve);
		});
	}

	/**
	Match the close events and ordering from `ws`. Closing during the handshake
	emits an error followed by an abnormal close with status 1006. Closing an
	open socket emits only status 1005, which `ws` uses when no close frame
	supplies a status. Queue the events so tests can deliver a late event from
	a superseded connection after the session has changed state.
	*/
	close(): void {
		if (this.closed) {
			return;
		}

		this.closed = true;
		const wasOpen = this.isOpen;

		queueMicrotask(() => {
			if (!wasOpen) {
				this.emit(
					'error',
					new Error(
						'WebSocket was closed before the connection was established'
					)
				);
			}

			this.emit('close', wasOpen ? 1005 : 1006, '');
		});
	}
}

export class FakeUpgradeFailure
	extends FakeEmitter<UpgradeFailureEvents>
	implements UpgradeFailure
{
	destroyed = false;
	public readonly statusCode?: number;
	public readonly headers: Readonly<
		Record<string, string | string[] | undefined>
	>;

	constructor(
		options: {
			readonly statusCode?: number;
			readonly headers?: Readonly<
				Record<string, string | string[] | undefined>
			>;
		} = {}
	) {
		const { statusCode, headers = {} } = options;
		super({ data: [], end: [] });
		this.statusCode = statusCode;
		this.headers = headers;
	}

	destroy(): void {
		this.destroyed = true;
	}
}

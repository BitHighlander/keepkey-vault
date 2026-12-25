/**
 * Every swarm emulator at once: its live screen, what it asks, and an answer for that
 * one emulator. Wallets here are disposable; the owner's own ones never appear.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react"
import { createPortal } from "react-dom"
import { Box, Button, Flex, Grid, Text, chakra } from "@chakra-ui/react"
import { EMULATOR_SWARM_DISABLED, MAX_SWARM, SWARM_TEST_SEEDS, type SwarmInstance } from "../../shared/emulator-swarm"
import type { EmulatorBuildInfo, SwapUiCommand } from "../../shared/types"
import { useUiTranslation } from "../i18n/ui"
import { onRpcMessage, rpcRequest } from "../lib/rpc"
import { Z } from "../lib/z-index"
import { EmulatorBuildOptions, useEmulatorNames } from "./EmulatorIdentity"
import { loadEmulatorFirmware, type EmulatorFirmwareChoices } from "./EmulatorWalletChooser"
import { ActionButton } from "./ui/ActionButton"

const FIELD = { px: "2", h: "32px", fontSize: "12px", color: "var(--text-0)", bg: "var(--ink-1)", border: "1px solid var(--ink-3)", borderRadius: "md" } as const
type Act = (what: "start" | "answer" | "auto-approve" | "stop" | "erase", body: Record<string, unknown>) => Promise<void>

/** What lies on top in the middle of the window: the grid, or a card of the real KeepKey above it. */
const onTop = () => document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2)?.closest<HTMLElement>("[role=dialog],[data-signing-overlay],[data-pairing-overlay]")

/** Pixel for pixel: 256 x 64, one bit each. */
function Screen({ data, label }: { data: string | null; label: string }) {
	const ref = useRef<HTMLCanvasElement>(null)
	useEffect(() => {
		const context = ref.current?.getContext("2d")
		if (!context) return
		const bytes = data ? atob(data) : ""
		const image = context.createImageData(256, 64)
		for (let i = 0; i < 256 * 64; i++) {
			const x = i % 256, y = i >> 8
			const light = (bytes.charCodeAt(x + (y >> 3) * 256) >> (y & 7)) & 1 ? 255 : 0
			image.data.set([light, light, light, 255], i * 4)
		}
		context.putImageData(image, 0, 0)
	}, [data])
	return <canvas ref={ref} width={256} height={64} role="img" aria-label={label}
		style={{ display: "block", width: "100%", imageRendering: "pixelated", borderRadius: 6, background: "#000" }} />
}

function EmulatorCard({ it, act, twice, build, builds }: { it: SwarmInstance; act: Act; twice: (id: string) => boolean; build: string | null; builds: EmulatorBuildInfo[] }) {
	const uiText = useUiTranslation()
	const { buildTitle } = useEmulatorNames()
	const [entry, setEntry] = useState("")
	const [erasing, setErasing] = useState(false)
	const { prompt } = it
	const me = { id: it.id, boot: it.boot }
	const running = it.state !== "stopped" && it.state !== "failed"
	useEffect(() => { setEntry("") }, [prompt?.id])
	const settled = useRef(0) // "Approve every page" comes up where Start was: a click before this was still meant for Start
	useLayoutEffect(() => { setErasing(false); return () => { if (!running || it.state === "starting") settled.current = Date.now() + 1000 } }, [it.state]) // before the paint: on a busy computer a click can come before an effect
	const answer = (reply: Record<string, unknown>) => act("answer", { ...me, prompt: prompt!.id, ...reply })
	const state = prompt ? uiText("Waiting") : { stopped: uiText("Saved"), starting: uiText("Starting…"), ready: uiText("Ready"), busy: uiText("Working…"), stopping: uiText("Stopping…"), failed: uiText("Failed") }[it.state]
	const secret = prompt?.kind === "pin" ? uiText("PIN") : uiText("Passphrase")
	const firmware = it.firmware && (it.build ? buildTitle({ id: it.build, version: it.firmware, label: builds.find(b => b.id === it.build)?.label }) : `v${it.firmware}`)
	const named = (control: string) => `${control}: ${it.id}`
	return (
		<Flex data-emulator={it.id} tabIndex={-1} outline="none" direction="column" gap="2" p="3" borderRadius="14px" bg="rgba(16,16,21,0.98)" border="1px solid" borderColor={prompt ? "var(--gold)" : "var(--ink-3)"} opacity={running ? 1 : 0.75}>
			<Flex justify="space-between" align="baseline" gap="2">
				<Text fontSize="13px" fontWeight="600" color="var(--text-0)" wordBreak="break-all">{it.id}</Text>
				<Flex flex="1" minW="40%" justify="flex-end" fontSize="11px" color={it.state === "failed" ? "var(--rose)" : prompt ? "var(--gold)" : "var(--text-2)"} whiteSpace="pre">
					{firmware && <><Text as="span" truncate title={firmware}>{firmware}</Text> · </>}{state}
				</Flex>
			</Flex>
			<Screen data={running ? it.screen : null} label={uiText("Screen of {{wallet}}", { wallet: it.id })} />
			<Box minH="126px" fontSize="12px" color="var(--text-1)" aria-live="polite">
				{it.error ? <Text color="var(--rose)">{it.error}</Text>
					: it.refusal && <Text>{uiText("Last request refused: {{reason}}", { reason: it.refusal })}</Text>}
				{prompt && <>
					{prompt.title && <Text fontWeight="600">{prompt.title}</Text>}
					{prompt.body && <Text whiteSpace="pre-wrap" overflowWrap="anywhere">{prompt.body}</Text>}
					{prompt.kind === "button"
						? <Flex gap="2" mt="2">
							<ActionButton size="xs" tone="teal" aria-label={uiText("Approve on {{wallet}}", { wallet: it.id })} onClick={() => answer({ approved: true })}>{uiText("Approve")}</ActionButton>
							<ActionButton size="xs" tone="rose" aria-label={uiText("Reject on {{wallet}}", { wallet: it.id })} onClick={() => answer({ approved: false })}>{uiText("Reject")}</ActionButton>
						</Flex>
						: <Flex as="form" gap="2" mt="2" onSubmit={(event: FormEvent) => { event.preventDefault(); void answer({ [prompt.kind]: entry }) }}>
							<chakra.input {...FIELD} flex="1" minW="0" type="password" autoComplete="off" value={entry} placeholder={secret} aria-label={named(secret)} onChange={(event: ChangeEvent<HTMLInputElement>) => setEntry(event.target.value)} />
							<ActionButton size="xs" h="32px" type="submit" aria-label={named(uiText("Continue"))}>{uiText("Continue")}</ActionButton>
							<Button size="xs" h="32px" variant="ghost" aria-label={named(uiText("Cancel"))} onClick={() => answer({ approved: false })}>{uiText("Cancel")}</Button>
						</Flex>}
					{prompt.kind === "pin" && <Text mt="1" fontSize="11px" color="var(--text-2)">{uiText("Type the PIN itself, not its places on the pad.")}</Text>}
				</>}
				{erasing && <>
					<Text>{uiText("Delete {{wallet}} and its recovery phrase from this computer?", { wallet: it.id })}</Text>
					<Flex gap="2" mt="2">
						<ActionButton size="xs" tone="rose" aria-label={named(uiText("Delete"))} onClick={() => { setErasing(false); void act("erase", { id: it.id }) }}>{uiText("Delete")}</ActionButton>
						<Button size="xs" variant="ghost" aria-label={named(uiText("Cancel"))} onClick={() => setErasing(false)}>{uiText("Cancel")}</Button>
					</Flex>
				</>}
			</Box>
			<Flex justify="space-between" align="center" gap="2" mt="auto">
				{running
					? <chakra.label display="flex" alignItems="center" gap="1.5" fontSize="11px" color="var(--text-2)" cursor="pointer">
						<input type="checkbox" aria-label={named(uiText("Approve every page"))} checked={it.autoApprove} disabled={it.state === "starting"} onChange={event => { if (Date.now() >= settled.current) void act("auto-approve", { ...me, on: event.target.checked }) }} />
						{uiText("Approve every page")}
					</chakra.label>
					: <ActionButton size="xs" tone="teal" aria-label={named(uiText("Start"))} onClick={() => act("start", { id: it.id, build })}>{uiText("Start")}</ActionButton>}
				{it.state === "stopped"
					? <Button size="xs" variant="ghost" color="var(--text-2)" aria-label={named(uiText("Delete"))} disabled={erasing} onClick={() => { if (!twice(it.id)) setErasing(true) }}>{uiText("Delete")}</Button>
					: <Button size="xs" variant="ghost" color="var(--text-2)" aria-label={it.state === "failed" ? named(uiText("Close")) : uiText("Stop {{wallet}}", { wallet: it.id })} disabled={it.state === "stopping"} onClick={() => act("stop", me)}>{it.state === "failed" ? uiText("Close") : uiText("Stop")}</Button>}
			</Flex>
		</Flex>
	)
}

/** The firmware picked last. The grid can close by itself, and a saved wallet must not land on other firmware for that. */
let picked = ""

export function EmulatorSwarm({ onClose }: { onClose: () => void }) {
	const uiText = useUiTranslation()
	const [all, setAll] = useState<SwarmInstance[]>([])
	const [problem, setProblem] = useState("")
	const [lost, setLost] = useState("") // the list did not come; gone with the next one
	const [firmware, setFirmware] = useState<EmulatorFirmwareChoices | null>(null)
	const [build, setBuild] = useState(picked)
	const [seed, setSeed] = useState("random")
	const [count, setCount] = useState("4")
	const panel = useRef<HTMLDivElement>(null)
	const [opener] = useState(() => document.activeElement as HTMLElement | null)
	const place = useRef<HTMLElement | null>(null) // the card that had the focus last
	const away = useRef(false) // the last click was on a card of the real KeepKey above the grid
	const typed = useRef(0) // when the grid had its last key
	const ordered = useRef(new Map<string, number>())

	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | undefined
		let open = true
		const read = async () => {
			try {
				const { instances } = await rpcRequest<{ instances: SwarmInstance[] }>("emulatorSwarm", { what: "list" }, 5000)
				if (open) { setAll(instances); setLost("") }
			} catch (error: any) {
				if (open && error?.message === EMULATOR_SWARM_DISABLED) return onClose()
				if (open) setLost(error?.message || uiText("Try again"))
			}
			if (open) timer = setTimeout(read, 250)
		}
		void read()
		void loadEmulatorFirmware().then(choices => {
			if (!open) return
			setFirmware(choices)
			if (!choices?.builds.some(b => b.id === picked)) setBuild(picked = "")
		})
		panel.current?.focus()
		return () => { open = false; clearTimeout(timer) }
	}, [])
	// The real KeepKey's WalletConnect question lies under the grid, and so does a swap that an app opens.
	useEffect(() => onRpcMessage("wc-pair-request", onClose), [onClose])
	useEffect(() => onRpcMessage("swap-cmd", (command: SwapUiCommand) => { if (command.kind === "open") onClose() }), [onClose])
	const close = () => { opener?.focus(); onClose() }
	/** The keyboard is the grid's, until a click on a card of the real KeepKey above it or Tab into one. Also when the
	 *  control that had the focus goes away or grey: the next Enter would approve what that KeepKey was asked to sign. */
	const regain = () => {
		const at = document.activeElement, top = onTop()
		if (panel.current!.contains(at) || (top && top !== panel.current && (away.current || top.contains(at)))) return false
		;(place.current?.isConnected ? place.current : panel.current!).focus({ preventScroll: true })
		return true
	}
	useLayoutEffect(() => { regain() }, [all])
	useEffect(() => {
		const click = (event: Event) => { away.current = !panel.current!.contains(event.target as Node) }
		const key = (event: KeyboardEvent) => {
			const back = regain(), at = document.activeElement!, inside = panel.current!.contains(at)
			if (inside) typed.current = Date.now()
			else if (!away.current && Date.now() - typed.current < 700) { // the rest of a PIN typed here: a card of the real KeepKey took the keyboard in the middle of it
				typed.current = Date.now()
				event.preventDefault()
				event.stopPropagation()
				return
			}
			if (event.key === "Tab") { // inside what lies on top. By hand: WebKit passes over buttons, and behind the grid is Settings
				event.preventDefault()
				event.stopPropagation()
				const controls = Array.from((onTop() ?? panel.current!).querySelectorAll<HTMLElement>("button:not(:disabled),input:not(:disabled),select:not(:disabled),summary,a[href]")).filter(el => el.getClientRects().length)
				if (event.shiftKey) controls.reverse()
				const way = event.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING
				;(controls.find(el => at.compareDocumentPosition(el) & way) ?? controls[0])?.focus()
				if (!panel.current!.contains(document.activeElement)) typed.current = 0 // gone to that card on purpose
			} else if (inside) {
				if (event.key === "Escape" && onTop() !== panel.current) return // that card says "Esc to reject", and nobody sees the grid under it
				event.stopPropagation()
				if (back || (event.key === "Enter" && event.repeat)) event.preventDefault() // held down, a key is still one answer
				if (event.key === "Escape") close()
			} else if (event.key === "Enter" && at.closest("[data-signing-overlay] :is(button,summary,a)")) event.stopPropagation() // that card takes it for Approve, also on Reject
		}
		document.addEventListener("pointerdown", click, true)
		document.addEventListener("keydown", key, true)
		return () => { document.removeEventListener("pointerdown", click, true); document.removeEventListener("keydown", key, true) }
	}, [])

	/** A double click is one click. Its second half would hit what the first one put there: "Approve every page"
	 *  where Start was, or the next card where the deleted one was. */
	const twice = useCallback((id: string) => Date.now() - Math.max(ordered.current.get(id) ?? 0, ordered.current.get("erase") ?? 0) < 500, [])
	const act = useCallback<Act>(async (what, body) => {
		if (body.id) {
			if (twice(body.id as string)) return
			ordered.current.set(what === "erase" ? what : body.id as string, Date.now())
		}
		setProblem("")
		try { await rpcRequest("emulatorSwarm", { what, body }, 60000) }
		catch (error: any) {
			if (what === "start" && /was stopped\.$/.test(error?.message)) return // as asked, while it was starting
			setProblem(error?.message || uiText("Try again"))
		}
	}, [uiText, twice])
	const running = all.filter(it => it.state !== "stopped")
	const free = MAX_SWARM - running.length
	const add = (event: FormEvent) => {
		event.preventDefault()
		if (twice("")) return
		ordered.current.set("", Date.now())
		for (let n = Math.min(Number(count) || 1, free); n > 0; n--) void act("start", { seed, build: build || null })
	}
	return createPortal(
		<Flex ref={panel} tabIndex={-1} position="fixed" inset="0" zIndex={Z.dialog} direction="column" gap="3" p="5" bg="var(--ink-0)" outline="none"
			role="dialog" aria-modal="true" aria-label={uiText("Emulator swarm")}
			onFocus={event => { place.current = event.target.closest<HTMLElement>("[data-emulator]"); away.current = false }}>
			<Flex justify="space-between" align="flex-start" gap="4">
				<Box>
					<Text fontSize="lg" fontWeight="700" color="var(--text-0)">{uiText("Emulator swarm")}</Text>
					<Text fontSize="12px" color="var(--text-2)">{uiText("Each emulator runs on its own with a disposable test wallet. Never send real money to one.")}</Text>
				</Box>
				<Button size="sm" variant="ghost" onClick={close}>{uiText("Close")}</Button>
			</Flex>
			<Flex as="form" onSubmit={add} gap="2" wrap="wrap" align="center">
				<chakra.input {...FIELD} w="64px" type="number" min={1} max={Math.max(free, 1)} aria-label={uiText("How many emulators")} value={count} onChange={(event: ChangeEvent<HTMLInputElement>) => setCount(event.target.value)} />
				<chakra.select {...FIELD} aria-label={uiText("Recovery phrase")} value={seed} onChange={(event: ChangeEvent<HTMLSelectElement>) => setSeed(event.target.value)}>
					<option value="random">{uiText("New random recovery phrase")}</option>
					{Object.keys(SWARM_TEST_SEEDS).map(name => <option key={name} value={name}>{uiText("Public test phrase: {{word}} …", { word: name })}</option>)}
				</chakra.select>
				<chakra.select {...FIELD} maxW="360px" aria-label={uiText("Emulator firmware")} value={build} onChange={(event: ChangeEvent<HTMLSelectElement>) => setBuild(picked = event.target.value)}>
					<EmulatorBuildOptions builds={firmware?.builds ?? []} next={null} />
				</chakra.select>
				<ActionButton type="submit" size="sm" tone="primary" disabled={free < 1}>{uiText("Start")}</ActionButton>
				{running.length > 0 && <Button size="sm" variant="ghost" onClick={() => running.forEach(it => { void act("stop", { id: it.id, boot: it.boot }) })}>{uiText("Stop all")}</Button>}
			</Flex>
			{(problem || lost) && <Text role="alert" fontSize="12px" color="var(--rose)">{problem || lost}</Text>}
			<Box flex="1" overflowY="auto">
				{all.length
					? <Grid templateColumns="repeat(auto-fill, minmax(280px, 1fr))" gap="3" pb="4">{all.map(it => <EmulatorCard key={it.id} it={it} act={act} twice={twice} build={build || null} builds={firmware?.builds ?? []} />)}</Grid>
					: <Text fontSize="13px" color="var(--text-2)">{uiText("No emulators yet. Choose how many and press Start.")}</Text>}
			</Box>
		</Flex>,
		document.body,
	)
}

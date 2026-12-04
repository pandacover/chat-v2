// The bridge for the computer-use overlay: it hears what to draw, says where its controls are, and
// can only press them. It never gets the app's full API.
import { contextBridge, ipcRenderer } from 'electron'
import type { ComputerOverlayBridge, OverlayPoint, OverlayPointHit, OverlayState } from './computer-overlay'

/** Calls `listener` with each message on `channel`; returns a function that stops listening. */
const listen = <A>(channel: string, listener: (a: A) => void) => {
  const on = (_e: unknown, a: A) => listener(a)
  ipcRenderer.on(channel, on)
  return () => void ipcRenderer.off(channel, on)
}

const bridge: ComputerOverlayBridge = {
  onState: (listener) => listen<OverlayState>('computer-overlay:state', listener),
  hits: (rects) => ipcRenderer.send('computer-overlay:hits', rects),
  press: (what: string, id?: string) => ipcRenderer.send('computer-overlay:press', what, id),
  onPoint: (listener) => listen<OverlayPoint | null>('computer-overlay:point', listener),
  pointHover: (at) => ipcRenderer.send('computer-overlay:point-hover', at),
  onPointHit: (listener) => listen<OverlayPointHit>('computer-overlay:point-hit', listener),
  pointDragging: (on) => ipcRenderer.send('computer-overlay:point-dragging', on),
  pointDone: (mark) => ipcRenderer.send('computer-overlay:point-done', mark),
  pointCancel: () => ipcRenderer.send('computer-overlay:point-cancel')
}

contextBridge.exposeInMainWorld('computerOverlay', bridge)

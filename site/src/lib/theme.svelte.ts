// Light, Dark or System, as in Tomo's sidebar. The pick is kept in localStorage; app.html applies it
// before the first paint, and this keeps it applied (and follows the OS while on System).
export type ThemePick = 'light' | 'dark' | 'system';

const KEY = 'tomo-site:theme';

const systemDark = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-color-scheme: dark)').matches;

const apply = (pick: ThemePick) => {
	const root = document.documentElement;
	const next = pick === 'dark' || (pick === 'system' && systemDark()) ? 'dark' : 'light';
	if (root.dataset.theme === next) return;
	// Every colour flips in one frame instead of each element easing on its own.
	root.classList.add('theme-swap');
	root.dataset.theme = next;
	requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('theme-swap')));
};

class Theme {
	pick = $state<ThemePick>('system');

	init() {
		const saved = localStorage.getItem(KEY);
		if (saved === 'light' || saved === 'dark' || saved === 'system') this.pick = saved;
		apply(this.pick);
		const media = matchMedia('(prefers-color-scheme: dark)');
		const follow = () => this.pick === 'system' && apply('system');
		media.addEventListener('change', follow);
		return () => media.removeEventListener('change', follow);
	}

	set(pick: ThemePick) {
		this.pick = pick;
		localStorage.setItem(KEY, pick);
		apply(pick);
	}
}

export const theme = new Theme();

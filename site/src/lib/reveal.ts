// Fades a block up as it scrolls into view, once. Without IntersectionObserver, or with reduced
// motion, it just shows.
export const reveal = (node: HTMLElement, delay = 0) => {
	if (typeof IntersectionObserver === 'undefined' || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
	// Already on screen at load: leave it be, so the first view never flashes.
	if (node.getBoundingClientRect().top < innerHeight) return;
	node.style.opacity = '0';
	node.style.translate = '0 16px';
	node.style.transition = `opacity 700ms cubic-bezier(0.16, 1, 0.3, 1) ${delay}ms, translate 700ms cubic-bezier(0.16, 1, 0.3, 1) ${delay}ms`;
	const io = new IntersectionObserver(
		(entries) => {
			if (!entries.some((e) => e.isIntersecting)) return;
			node.style.opacity = '';
			node.style.translate = '';
			io.disconnect();
		},
		{ rootMargin: '0px 0px -10% 0px' }
	);
	io.observe(node);
	return { destroy: () => io.disconnect() };
};

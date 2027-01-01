/** Leaving the web interface for another address; an object, so that tests can stand in for it. */
export const away = {
  to(url: string): void {
    window.location.assign(url);
  },
};

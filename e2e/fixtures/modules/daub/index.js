// A framed (host API v2) module over the whole window ("page.overlay") for the e2e tests: it paints one
// canvas where the test says (window.daub, in the window's px), or none (window.daub(null)).
export default {
  id: "daub",
  hostApi: 2,
  mount: {
    "page-overlay"(el) {
      const cv = document.createElement("canvas");
      cv.width = 60;
      cv.height = 60;
      cv.getContext("2d").fillRect(0, 0, 60, 60);
      cv.style.position = "absolute";
      window.daub = at => {
        if (!at) return void cv.remove();
        Object.assign(cv.style, { left: at.x + "px", top: at.y + "px", width: at.w + "px", height: at.h + "px" });
        el.append(cv);
      };
      return () => cv.remove();
    },
  },
};

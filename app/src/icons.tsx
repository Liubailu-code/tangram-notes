import React from "react";

export function NavIcon({ folder = false, open = false }: { folder?: boolean; open?: boolean }) {
  return <svg className="nav-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {folder
      ? <path d={open ? "M2.5 7V5a1.5 1.5 0 0 1 1.5-1.5h4l2 2h6A1.5 1.5 0 0 1 17.5 7M2.5 7h15l-2 9h-12z" : "M2.5 6V5A1.5 1.5 0 0 1 4 3.5h4l2 2h6A1.5 1.5 0 0 1 17.5 7v8A1.5 1.5 0 0 1 16 16.5H4A1.5 1.5 0 0 1 2.5 15z"}/>
      : <><path d="M5 2.5h7l4 4V17H5zM12 2.5v4h4M8 10h5M8 13h5"/></>}
  </svg>;
}

import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import App from "./App"
import "./styles/app.css"
import "./styles/motion.css"
import "./styles/desktop.css"

const container = document.getElementById("root")
if (!container) throw new Error("index.html is missing #root")

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

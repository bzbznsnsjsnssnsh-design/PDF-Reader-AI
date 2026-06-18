import { Switch, Route, Router as WouterRouter } from "wouter";
import MangaReader from "@/pages/MangaReader";

function App() {
  return (
    <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
      <Switch>
        <Route path="/" component={MangaReader} />
        <Route path="*" component={MangaReader} />
      </Switch>
    </WouterRouter>
  );
}

export default App;

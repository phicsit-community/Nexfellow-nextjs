"use client";

import Premium from "@/Pages/Premium/Premium";
import PrivateLayout from "@/layouts/PrivateLayout";
import PrivateRoutes from "@/utils/PrivateRoutes";

// Premium is a sidebar tab, so it needs the app layout: without it there was no
// header or menu to get back to the rest of the app, most visibly on mobile (#93)
export default function PremiumPage() {
  return (
    <PrivateRoutes>
      <PrivateLayout>
        <Premium />
      </PrivateLayout>
    </PrivateRoutes>
  );
}
